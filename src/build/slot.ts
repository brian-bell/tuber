import { setTimeout as delay } from "node:timers/promises";

// One use of the offline checker at a time, whoever asks: a build's own check and the
// recheck a publication makes both end up at the same checker socket, and a second
// guest must not start while the first one runs. First come, first served.
// `busy` says a checker that an earlier caller lost may still be running, which holds
// the next use back even though the slot itself is free.
export class Slot {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly busy?: () => boolean, private readonly pollMs = 1_000) {}

  // Runs `work` once every earlier use has ended. When `signal` aborts before then,
  // `work` never runs and the answer is undefined; the uses behind it still wait for the ones ahead.
  async use<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T | undefined> {
    const before = this.tail;
    let finish!: () => void;
    const mine = new Promise<void>((resolve) => (finish = resolve));
    this.tail = Promise.all([before, mine]).then(() => undefined);
    let leave = () => {};
    try {
      const aborted = new Promise<"aborted">((resolve) => {
        if (signal?.aborted) return resolve("aborted");
        const onAbort = () => resolve("aborted");
        signal?.addEventListener("abort", onAbort, { once: true });
        // A signal that lives as long as the service must not keep one listener for each use that has come and gone.
        leave = () => signal?.removeEventListener("abort", onAbort);
      });
      const turn = await Promise.race([before.then(() => "turn" as const), aborted]);
      if (turn === "aborted") return undefined;
      leave();
      while (this.busy?.() && !signal?.aborted) await delay(this.pollMs, undefined, signal ? { signal } : undefined).catch(() => {});
      return signal?.aborted ? undefined : await work();
    } finally {
      leave();
      finish();
    }
  }
}
