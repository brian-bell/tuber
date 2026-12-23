import { existsSync, rmSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineSignal, defineTask, Harness, type Conversation, type TaskRuntime } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// Part durable-intake of TUBE-139's approved plan. The kernel keeps one record per Telegram update that the
// bot has accepted: the update's key and number, and nothing else. Nothing the owner typed or a model wrote ever
// reaches this file, because pi durable can never erase what it has stored; the text waits in a ledger row that the
// bot deletes when the update's task ends, and the ledger also counts the model turns a restart cut off.
export const KERNEL_VERSION = "1.11.0";
export const KERNEL_FILE = "session.sqlite";
// The file starts fresh at start when it has passed this size and holds no unfinished work.
export const ROTATE_BYTES = 64 * 1024 * 1024;
// How long a task whose reply Telegram did not accept waits before it runs again.
export const RETRY_MS = 60_000;

// An update as the kernel names it: the key is the durable identity (it holds the bot), the id the Telegram number that orders it.
export interface Ref {
  key: string;
  id: number;
}

export interface KernelHost {
  // Whether the update still has its saved row, and belongs to this bot's owner. A row already deleted means it was answered.
  pending(ref: Ref): boolean;
  // Called as a run starts, once its turn has come: whether to run it, to tell the owner it was cut off twice, or to tell them that a command
  // which cannot safely run twice was interrupted and may or may not have finished.
  begin(ref: Ref): "run" | "give-up" | "uncertain";
  // Handles the update to its end, or sends again the reply an earlier run made and Telegram did not accept. False when a reply it owed was
  // still not accepted, so the update is tried again.
  run(ref: Ref): Promise<boolean>;
  // Tells the owner, in one line, that the update was cut off twice. False when Telegram did not accept it.
  giveUp(ref: Ref): Promise<boolean>;
  // Tells the owner, in one line, that an interrupted command was not run again and its result is unknown. False when Telegram did not accept it.
  uncertain(ref: Ref): Promise<boolean>;
  // Removes the update's saved row and anything kept for it; called before the task is recorded as ended.
  done(ref: Ref): void;
  // Part durable-lookups: a web or 30-day lookup is a task of its own, keyed `lookup:<bot>:<update_id>`. Absent, a host has no lookups.
  lookups?: LookupHost;
  // A question's ten minutes ended unanswered: its words and doing leave the ledger row.
  expired?(kind: string, ref: string): void;
}

// The one answer a question's task sleeps on. Only the word, never what was asked or typed.
const Answer = defineSignal({ name: "tuber.answer", version: 1, schema: obj({ decision: str() }) });

// What a question's task holds: which kind and which row, and nothing the owner typed or was asked.
interface QuestionInput {
  kind: string;
  ref: string;
  until: number;
}

export interface LookupHost {
  // Whether the lookup still has its saved row. A row already deleted means it ended.
  pending(ref: Ref): boolean;
  // A run starts: whether to run, or to tell the owner one line that restarts cut it off twice.
  begin(ref: Ref): "run" | "give-up";
  // Runs the lookup to its end ("ended": its answer was sent, or it was dropped on purpose), or until the service stopped it ("stopped": its
  // row stays and the next start runs it once more).
  run(ref: Ref): Promise<"ended" | "stopped">;
  // The one line. False when Telegram did not accept it, so it is tried again.
  giveUp(ref: Ref): Promise<boolean>;
  // Removes the lookup's saved row; called before the task is recorded as ended.
  done(ref: Ref): void;
}

export interface KernelOptions {
  now?: () => number;
  // Called with the error that ended the harness, or that a host callback raised; the bot ends the process.
  onFailure?: (err: Error) => void;
  // Called whenever the summary changes; the bot writes it to the ledger for `status`.
  onSummary?: (summary: KernelSummary) => void;
  rotateBytes?: number;
  retryMs?: number;
}

export interface KernelSummary {
  version: string;
  opened: string;
  resumed: number;
  unfinished: number;
  gaveUp: number;
  setAside: number;
}

type State = { phase: "run" };

class Closed extends Error {}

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

// SQLite says "not a database" (26) or "corrupt" (11) for a file it cannot read. The library wraps what the adapter throws, so the whole
// chain of causes is read. Anything else, the disk's or the lock's errors included, says nothing about the file and is a storage error.
export function refused(err: unknown, seen = new Set<unknown>()): boolean {
  if (typeof err !== "object" || err === null || seen.has(err)) return false;
  seen.add(err);
  const e = err as { errcode?: number; cause?: unknown; errors?: unknown };
  if (e.errcode === 26 || e.errcode === 11) return true;
  return refused(e.cause, seen) || (Array.isArray(e.errors) && e.errors.some((inner) => refused(inner, seen)));
}

const sidecars = (dir: string, name: string) => ["", "-wal", "-shm", "-journal"].map((suffix) => join(dir, name + suffix)).filter((path) => existsSync(path));

const bytes = (dir: string) => sidecars(dir, KERNEL_FILE).reduce((total, path) => total + statSync(path).size, 0);

export class Kernel {
  private readonly order: Ref[] = [];
  private readonly waiting = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
  private summaryState: KernelSummary;
  private closing = false;
  private admitting: Promise<unknown> = Promise.resolve();
  private readonly flying = new Set<Promise<void>>();
  private onSummary: ((summary: KernelSummary) => void) | undefined;

  private constructor(
    private readonly harness: Harness,
    private readonly root: Conversation,
    private readonly lock: DatabaseSync,
    private readonly task: ReturnType<typeof makeTask>,
    private readonly lookupTask: ReturnType<typeof makeLookupTask>,
    private readonly questionTask: ReturnType<typeof makeQuestionTask>,
    summary: KernelSummary,
    readonly fail: (err: Error) => void,
  ) {
    this.summaryState = summary;
  }

  static async open(dir: string, host: KernelHost, options: KernelOptions = {}): Promise<Kernel> {
    const lock = lockState(dir);
    try {
      const now = options.now ?? Date.now;
      const file = join(dir, KERNEL_FILE);
      const fail = (err: Error) => options.onFailure?.(err);
      let kernel: Kernel | undefined;
      const task = makeTask(() => kernel!, host, options.retryMs ?? RETRY_MS);
      const lookupTask = makeLookupTask(() => kernel!, host, options.retryMs ?? RETRY_MS);
      const questionTask = makeQuestionTask(host);
      const attempt = async () => {
        const registry = createRegistry();
        registry.install(defineExtension({ name: "tuber.kernel", tasks: [task, lookupTask, questionTask] }));
        const storage = await openNodeSqliteStorage(file);
        try {
          // A failure while opening is classified below, never reported: the process must not end before a refused file is set aside.
          const harness = await Harness.open(storage, { now, models: createModels(), registry, settings: { restartLimit: Infinity }, onReport: (report) => {
            if (report.kind === "storage_failed" && kernel) fail(report.error as Error);
          } }, BACKGROUND_CONTEXT);
          return { harness, root: await harness.root(BACKGROUND_CONTEXT) };
        } catch (err) {
          await storage.close(BACKGROUND_CONTEXT).catch(() => {});
          throw err;
        }
      };
      let setAside = 0;
      let opened: { harness: Harness; root: Conversation };
      try {
        opened = await attempt();
      } catch (first) {
        if (!refused(first) || !existsSync(file)) throw first;
        // Only the database and its own sidecars move: archives of earlier refused files stay where they are. The owner's updates are
        // not lost, because their text is still in the ledger and each is recorded again.
        const suffix = `refused-${stamp(now())}`;
        for (const path of sidecars(dir, KERNEL_FILE)) renameSync(path, `${path}.${suffix}`);
        setAside = 1;
        opened = await attempt();
      }
      // Nothing is unfinished and the file has grown large: the work it holds is all done, so it starts fresh. Under the lock, so no other bot is writing it.
      if (bytes(dir) > (options.rotateBytes ?? ROTATE_BYTES) && (await opened.harness.inspect(BACKGROUND_CONTEXT)).tasks.length === 0) {
        await opened.harness.close(BACKGROUND_CONTEXT);
        for (const path of sidecars(dir, KERNEL_FILE)) rmSync(path);
        opened = await attempt();
      }
      const summary: KernelSummary = { version: KERNEL_VERSION, opened: new Date(now()).toISOString(), resumed: 0, unfinished: 0, gaveUp: 0, setAside };
      kernel = new Kernel(opened.harness, opened.root, lock, task, lookupTask, questionTask, summary, fail);
      kernel.onSummary = options.onSummary;
      kernel.change({});
      void opened.harness.closed.then((end) => {
        if (end.kind === "failed" && !kernel!.closing) fail(end.error as Error);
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

  change(part: Partial<KernelSummary>): void {
    this.summaryState = { ...this.summaryState, ...part };
    try {
      this.onSummary?.(this.summaryState);
    } catch (err) {
      // The summary lives in the ledger: a failed write is a storage error, and must not end a task that has already been recorded.
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // The updates whose tasks have not ended.
  async live(): Promise<Ref[]> {
    const { tasks } = await this.harness.inspect(BACKGROUND_CONTEXT);
    return tasks
      .filter((t) => t.record.kind === "tuber.update")
      .map((t) => t.record.input as unknown as Ref)
      .sort((a, b) => a.id - b.id);
  }

  get stopping(): boolean {
    return this.closing;
  }

  // The lookups whose tasks have not ended.
  async liveLookups(): Promise<Ref[]> {
    const { tasks } = await this.harness.inspect(BACKGROUND_CONTEXT);
    return tasks.filter((t) => t.record.kind === "tuber.lookup").map((t) => t.record.input as unknown as Ref);
  }

  // Records the lookup's task once; a second call for the same key finds the first. A lookup is not in the update line: it runs beside it.
  admitLookup(ref: Ref): Promise<void> {
    const created = this.admitting.then(async () => {
      if ((await this.liveLookups()).some((u) => u.key === ref.key)) return;
      await this.root.commit(async (tx) => {
        await tx.createTask(this.lookupTask, ref, { ownership: { kind: "conversation" } });
      }, BACKGROUND_CONTEXT);
    });
    this.admitting = created.catch(() => {});
    return created;
  }

  private async questionTasks() {
    const { tasks } = await this.harness.inspect(BACKGROUND_CONTEXT);
    return tasks.filter((t) => t.record.kind === "tuber.question").map((t) => ({ id: t.record.id, input: t.record.input as unknown as QuestionInput }));
  }

  // Starts the task of a question once; a second call for the same ref finds the first.
  question(kind: string, ref: string, until: number): Promise<void> {
    const created = this.admitting.then(async () => {
      if ((await this.questionTasks()).some((q) => q.input.ref === ref)) return;
      await this.root.commit(async (tx) => {
        await tx.createTask(this.questionTask, { kind, ref, until } satisfies QuestionInput, { ownership: { kind: "conversation" } });
      }, BACKGROUND_CONTEXT);
    });
    this.admitting = created.catch(() => {});
    return created;
  }

  // Delivers the answer to the question's task, which then ends. A task that is gone or already answered has nothing to end.
  async settle(ref: string, decision: string): Promise<void> {
    const found = (await this.questionTasks()).find((q) => q.input.ref === ref);
    if (found) await this.harness.signal(found.id, Answer, "answer", { decision }, BACKGROUND_CONTEXT);
  }

  // The refs whose tasks are live, so a question saved without one (a stop between the two writes) can be given its task.
  async liveQuestions(): Promise<Set<string>> {
    return new Set((await this.questionTasks()).map((q) => q.input.ref));
  }

  // Records the update's task once; a second call for the same key finds the first.
  admit(ref: Ref): Promise<void> {
    // The turn is reserved at once, in call order, so two updates admitted together still start in order.
    this.enqueue(ref);
    const created = this.admitting.then(async () => {
      if ((await this.live()).some((u) => u.key === ref.key)) return;
      await this.root.commit(async (tx) => {
        await tx.createTask(this.task, ref, { ownership: { kind: "conversation" } });
      }, BACKGROUND_CONTEXT);
      this.change({ unfinished: this.summaryState.unfinished + 1 });
    });
    this.admitting = created.catch(() => {});
    return created;
  }

  // Lets the scheduler run the tasks the last process left, in the order of their update numbers.
  async resume(): Promise<number> {
    const left = await this.live();
    for (const ref of left) this.enqueue(ref);
    this.change({ resumed: left.length, unfinished: left.length });
    this.harness.resume();
    return left.length;
  }

  // Waits for the ordering turn: an update starts only once every lower number of the same line has started.
  /** Used by the update task. */
  turn(ref: Ref): Promise<void> {
    if (this.closing) return Promise.reject(new Closed());
    if (this.order[0]?.key === ref.key || !this.order.some((r) => r.key === ref.key)) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiting.set(ref.key, { resolve, reject }));
  }

  // A task past its turn is flying until it has ended its record; a stop waits for these before it seals the file, so no finished update is left unended.
  fly(): () => void {
    let land!: () => void;
    const flight = new Promise<void>((resolve) => (land = resolve));
    this.flying.add(flight);
    return () => {
      land();
      this.flying.delete(flight);
    };
  }

  dispatched(ref: Ref): void {
    const at = this.order.findIndex((r) => r.key === ref.key);
    if (at >= 0) this.order.splice(at, 1);
    const next = this.order[0];
    if (next === undefined) return;
    this.waiting.get(next.key)?.resolve();
    this.waiting.delete(next.key);
  }

  private enqueue(ref: Ref): void {
    if (this.order.some((r) => r.key === ref.key)) return;
    this.order.push(ref);
    this.order.sort((a, b) => a.id - b.id);
  }

  // A stop lets updates already started run to their end, and updates still waiting for their turn go back to waiting for the next start, rows intact.
  async close(): Promise<void> {
    this.closing = true;
    await this.admitting;
    for (const waiter of this.waiting.values()) waiter.reject(new Closed());
    this.waiting.clear();
    while (this.flying.size > 0) await Promise.allSettled([...this.flying]);
    await this.harness.close(BACKGROUND_CONTEXT).catch(() => {});
    try {
      this.lock.exec("ROLLBACK");
    } catch {}
    this.lock.close();
  }
}

// The task reaches the kernel it runs in through `kernel()`, since the task is defined before the kernel exists.
function makeTask(kernel: () => Kernel, host: KernelHost, retryMs: number) {
  type Runtime = TaskRuntime<Ref, State, null, object>;
  const finish = async (runtime: Runtime, context: Parameters<Runtime["commit"]>[1]) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
    kernel().change({ unfinished: Math.max(0, kernel().summary.unfinished - 1) });
  };
  // A reply Telegram did not accept, or an error from the ledger, leaves the row where it is and the task asleep: it runs again later, or at the next start.
  const later = (runtime: Runtime, context: Parameters<Runtime["commit"]>[1]) =>
    runtime.commit(() => ({ status: "sleeping", until: runtime.now() + retryMs, checkpoint: { phase: "run" } }), context);
  return defineTask<Ref, State, null>({
    name: "tuber.update",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const ref = task.input;
        const k = kernel();
        let ended = false;
        let land = () => {};
        try {
          if (!host.pending(ref)) {
            k.dispatched(ref);
            return void (await finish(runtime, context));
          }
          await k.turn(ref);
          land = k.fly();
          let sent: boolean;
          const begun = host.begin(ref);
          if (begun !== "run") {
            k.dispatched(ref);
            sent = await (begun === "give-up" ? host.giveUp(ref) : host.uncertain(ref));
            if (sent && begun === "give-up") k.change({ gaveUp: k.summary.gaveUp + 1 });
          } else {
            const handled = host.run(ref);
            k.dispatched(ref);
            sent = await handled;
          }
          if (sent) {
            host.done(ref);
            ended = true;
          }
        } catch (err) {
          k.dispatched(ref);
          // A stop while waiting its turn leaves the task as it is for the next start.
          if (err instanceof Closed) return;
          k.fail(err instanceof Error ? err : new Error(String(err)));
        }
        try {
          if (ended) return void (await finish(runtime, context));
          await later(runtime, context);
        } finally {
          land();
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

// A lookup runs to its end beside the update line. A stop leaves its task as it is, so the next start runs it once more; a reply Telegram did
// not accept, or an error from the ledger, leaves the task asleep to try again.
function makeLookupTask(kernel: () => Kernel, host: KernelHost, retryMs: number) {
  type Runtime = TaskRuntime<Ref, State, null, object>;
  return defineTask<Ref, State, null>({
    name: "tuber.lookup",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const ref = task.input;
        const k = kernel();
        const lookups = host.lookups;
        if (k.stopping) return;
        const end = (runtime: Runtime) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
        if (!lookups || !lookups.pending(ref)) return void (await end(runtime));
        const land = k.fly();
        let ended = false;
        try {
          if (lookups.begin(ref) === "give-up") {
            if (await lookups.giveUp(ref)) {
              lookups.done(ref);
              ended = true;
            }
          } else if ((await lookups.run(ref)) === "ended") {
            lookups.done(ref);
            ended = true;
          } else {
            return;
          }
        } catch (err) {
          k.fail(err instanceof Error ? err : new Error(String(err)));
        } finally {
          land();
        }
        if (ended) return void (await end(runtime));
        await runtime.commit(() => ({ status: "sleeping", until: runtime.now() + retryMs, checkpoint: { phase: "run" } }), context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

// Sleeps until the owner's one answer or the deadline, which is absolute and the same one the ledger row holds, so the ten minutes run through
// downtime and a crash before the first sleep was written starts no new delay. A deadline that passed while the bot was down wakes the task at start.
function makeQuestionTask(host: KernelHost) {
  type Runtime = TaskRuntime<QuestionInput, { phase: "wait" } | { phase: "woke" }, null, object>;
  return defineTask<QuestionInput, { phase: "wait" } | { phase: "woke" }, null>({
    name: "tuber.question",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: (task, runtime: Runtime, context) =>
        runtime.commit(() => ({ status: "sleeping", signals: [Answer.key("answer")], until: task.input.until, checkpoint: { phase: "woke" } }), context),
      woke: async (task, runtime: Runtime, context) => {
        const state = await runtime.readSignal(Answer, "answer", context);
        if (state?.kind !== "value") host.expired?.(task.input.kind, task.input.ref);
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}
