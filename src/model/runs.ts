import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunStore } from "./loop.js";

const SIDECARS = ["", "-wal", "-shm", "-journal"];

// The files of the tool route's runs, one per owner message, in `runs/` under the state folder. A file holds the words of the
// owner's message and the model's, which pi durable cannot erase, so it lives only until the reply is recorded: it is deleted whole,
// with its -wal and -shm, and never kept past what a restart needs to answer or continue the one message it holds.
export class Runs {
  // Files a run in this process holds open. A file is never deleted under its run: its own end deletes it.
  private readonly open = new Set<string>();

  constructor(private readonly dir: string) {}

  // The key is the kernel's task key, `telegram:<bot>:<update id>`.
  static name(key: string): string | undefined {
    const match = /^telegram:(\d+):(\d+)$/.exec(key);
    return match ? `telegram-${match[1]}-${match[2]}.sqlite` : undefined;
  }

  store(key: string): RunStore | undefined {
    const name = Runs.name(key);
    return name === undefined ? undefined : { file: join(this.dir, name), requestId: key };
  }

  // Held from the moment a run opens its file until it has ended.
  async hold<T>(key: string, run: () => Promise<T>): Promise<T> {
    this.open.add(key);
    try {
      return await run();
    } finally {
      this.open.delete(key);
    }
  }

  // The run for this message is over and its reply recorded: the file goes.
  remove(key: string): void {
    const name = Runs.name(key);
    if (name !== undefined && !this.open.has(key)) this.wipe(name);
  }

  // /new and a change of gateway: no run outlives them.
  removeAll(): void {
    this.sweep(() => false);
  }

  // At start, and whenever a conversation ends: every file whose message no pending update owns.
  sweep(owned: (key: string) => boolean): void {
    if (!existsSync(this.dir)) return;
    for (const name of new Set(readdirSync(this.dir).map((file) => file.replace(/(-wal|-shm|-journal)$/, "")))) {
      const match = /^telegram-(\d+)-(\d+)\.sqlite$/.exec(name);
      const key = match ? `telegram:${match[1]}:${match[2]}` : undefined;
      if (key !== undefined && (this.open.has(key) || owned(key))) continue;
      this.wipe(name);
    }
  }

  private wipe(name: string): void {
    for (const suffix of SIDECARS) rmSync(join(this.dir, name + suffix), { force: true });
  }

  ensure(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
}
