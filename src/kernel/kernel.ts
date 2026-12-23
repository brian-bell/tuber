import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask, Harness, type Conversation } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// Part durable-intake of TUBE-139's approved plan. The kernel keeps one record per Telegram update that the
// bot has accepted: the update's key and number, and how many times a model turn was started for it. Nothing the
// owner typed or a model wrote ever reaches this file, because pi durable can never erase what it has stored; the
// text waits in a ledger row that the bot deletes when the update's task ends.
export const KERNEL_VERSION = "1.11.0";
export const KERNEL_FILE = "session.sqlite";
// A turn is started at most this many times: the first run, and one more after the restart that cut it off.
export const MAX_TRIES = 2;

export interface KernelHost {
  // Handles the update to its end, resolving once every reply it owes has been sent. Called again after a restart.
  run(id: number): Promise<void>;
  // Tells the owner, in one line, that the update was cut off twice and will not be answered again.
  giveUp(id: number): Promise<void>;
  // Whether the update still has its text row. A row already deleted means the update was answered.
  pending(id: number): boolean;
  // Deletes the update's text row; called once, before the task is recorded as ended.
  done(id: number): void;
}

export interface KernelOptions {
  now?: () => number;
  // Called with the error that ended the harness, which cannot be used again.
  onFailure?: (err: Error) => void;
  // Called whenever the summary changes; the bot writes it to the ledger for `status`.
  onSummary?: (summary: KernelSummary) => void;
}

export interface KernelSummary {
  version: string;
  opened: string;
  resumed: number;
  unfinished: number;
  gaveUp: number;
  setAside: number;
}

type Input = { key: string; id: number };
type State = { phase: "run"; tries: number };

// Held for the life of the process by an exclusive transaction on a file of its own: the operating system lets go of
// it when the process dies however it dies, so no stale lock is ever left, and pi durable never opens a file that
// another bot is writing.
function lockState(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, "kernel.lock"));
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    db.close();
    throw new Error(`another Tuber already holds the state folder ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return db;
}

const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\..*/, "");

export class Kernel {
  private readonly order: number[] = [];
  private readonly waiting = new Map<number, () => void>();
  private summaryState: KernelSummary;
  private ended = false;
  private admitting: Promise<unknown> = Promise.resolve();
  private onSummary: ((summary: KernelSummary) => void) | undefined;

  private constructor(
    private readonly harness: Harness,
    private readonly root: Conversation,
    private readonly lock: DatabaseSync,
    private readonly host: KernelHost,
    private readonly task: ReturnType<typeof makeTask>,
    summary: KernelSummary,
  ) {
    this.summaryState = summary;
  }

  static async open(dir: string, host: KernelHost, options: KernelOptions = {}): Promise<Kernel> {
    const lock = lockState(dir);
    try {
      const now = options.now ?? Date.now;
      const setAside: string[] = [];
      const gaveUp = { n: 0 };
      let kernel: Kernel | undefined;
      const task = makeTask(host, {
        turn: (id) => kernel!.turn(id),
        dispatched: (id) => kernel!.dispatched(id),
        gaveUp: () => {
          gaveUp.n += 1;
          kernel!.change({ gaveUp: gaveUp.n });
        },
        ended: () => kernel!.change({ unfinished: Math.max(0, kernel!.summaryState.unfinished - 1) }),
      });
      const file = join(dir, KERNEL_FILE);
      const attempt = async () => {
        const registry = createRegistry();
        registry.install(defineExtension({ name: "tuber.kernel", tasks: [task] }));
        const storage = await openNodeSqliteStorage(file);
        try {
          const harness = await Harness.open(
            storage,
            {
              models: createModels(),
              registry,
              // A task cut off by a crash is counted by its own checkpoint; the library's own limit would also count updates that only waited their turn.
              settings: { restartLimit: Infinity },
              onReport: (report) => {
                if (report.kind === "storage_failed") options.onFailure?.(report.error as Error);
              },
            },
            BACKGROUND_CONTEXT,
          );
          const root = await harness.root(BACKGROUND_CONTEXT);
          return { harness, root };
        } catch (err) {
          await storage.close(BACKGROUND_CONTEXT).catch(() => {});
          throw err;
        }
      };
      let opened: { harness: Harness; root: Conversation };
      try {
        opened = await attempt();
      } catch (first) {
        // A file the library refuses (damaged, or written by a release this one cannot read) is kept for a person to look at; the
        // owner's updates are not lost, because their text is still in the ledger and each is recorded again below.
        if (!existsSync(file)) throw first;
        const suffix = `refused-${stamp(now())}`;
        for (const name of readdirSync(dir)) {
          if (name === KERNEL_FILE || name.startsWith(`${KERNEL_FILE}-`)) renameSync(join(dir, name), join(dir, `${name}.${suffix}`));
        }
        setAside.push(suffix);
        opened = await attempt();
      }
      const summary: KernelSummary = { version: KERNEL_VERSION, opened: new Date(now()).toISOString(), resumed: 0, unfinished: 0, gaveUp: 0, setAside: setAside.length };
      kernel = new Kernel(opened.harness, opened.root, lock, host, task, summary);
      kernel.onSummary = options.onSummary;
      kernel.change({});
      void opened.harness.closed.then((end) => {
        if (end.kind === "failed" && !kernel!.ended) options.onFailure?.(end.error as Error);
      });
      return kernel;
    } catch (err) {
      lock.close();
      throw err;
    }
  }

  get summary(): KernelSummary {
    return this.summaryState;
  }

  private change(part: Partial<KernelSummary>): void {
    this.summaryState = { ...this.summaryState, ...part };
    this.onSummary?.(this.summaryState);
  }

  // The keys of the updates whose tasks have not ended.
  async live(): Promise<{ key: string; id: number }[]> {
    const { tasks } = await this.harness.inspect(BACKGROUND_CONTEXT);
    return tasks
      .filter((t) => t.record.kind === "tuber.update")
      .map((t) => t.record.input as Input)
      .sort((a, b) => a.id - b.id);
  }

  // Records the update's task once; a second call for the same key finds the first.
  admit(key: string, id: number): Promise<void> {
    // The turn is reserved at once, in call order, so two updates admitted together still start in order.
    this.enqueue(id);
    const created = this.admitting.then(async () => {
      if ((await this.live()).some((u) => u.key === key)) return;
      await this.root.commit(async (tx) => {
        await tx.createTask(this.task, { key, id }, { ownership: { kind: "conversation" } });
      }, BACKGROUND_CONTEXT);
      this.change({ unfinished: this.summaryState.unfinished + 1 });
    });
    this.admitting = created.catch(() => {});
    return created;
  }

  // Lets the scheduler run the tasks the last process left, in the order of their update numbers.
  async resume(): Promise<number> {
    const left = await this.live();
    for (const u of left) this.enqueue(u.id);
    this.change({ resumed: left.length, unfinished: left.length });
    this.harness.resume();
    return left.length;
  }

  async unfinished(): Promise<number> {
    return (await this.live()).length;
  }

  // Waits for the ordering turn: an update starts only once every lower number has started.
  private turn(id: number): Promise<void> {
    if (this.order[0] === id || !this.order.includes(id)) return Promise.resolve();
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }

  private dispatched(id: number): void {
    const at = this.order.indexOf(id);
    if (at >= 0) this.order.splice(at, 1);
    const next = this.order[0];
    if (next !== undefined) this.waiting.get(next)?.();
    if (next !== undefined) this.waiting.delete(next);
  }

  private enqueue(id: number): void {
    if (this.order.includes(id)) return;
    this.order.push(id);
    this.order.sort((a, b) => a - b);
  }

  async close(): Promise<void> {
    this.ended = true;
    await this.harness.close(BACKGROUND_CONTEXT).catch(() => {});
    try {
      this.lock.exec("ROLLBACK");
    } catch {}
    this.lock.close();
  }
}

function makeTask(host: KernelHost, order: { turn(id: number): Promise<void>; dispatched(id: number): void; gaveUp(): void; ended(): void }) {
  const finish = async (runtime: { commit: (change: () => { status: "terminal"; outcome: { status: "completed"; result: null } }, context: never) => Promise<unknown> }, context: unknown) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context as never);
    order.ended();
  };
  return defineTask<Input, State, null>({
    name: "tuber.update",
    version: 1,
    initial: () => ({ phase: "run", tries: 0 }),
    phases: {
      run: async (task, runtime, context) => {
        const { id } = task.input;
        const tries = task.state.checkpoint.tries;
        if (!host.pending(id)) {
          order.dispatched(id);
          return void (await finish(runtime, context));
        }
        await order.turn(id);
        if (tries >= MAX_TRIES) {
          order.gaveUp();
          order.dispatched(id);
          await host.giveUp(id);
          host.done(id);
          return void (await finish(runtime, context));
        }
        // Recorded before the turn starts, so a kill during it is counted, and one while the update only waited is not.
        await runtime.commit(() => ({ status: "running", checkpoint: { phase: "run", tries: tries + 1 } }), context);
        const handled = host.run(id);
        order.dispatched(id);
        await handled;
        host.done(id);
        await finish(runtime, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}
