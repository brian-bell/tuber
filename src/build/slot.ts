// One use of the offline checker at a time, whoever asks: a build's own check and the
// recheck a publication makes both end up at the same checker socket, and a second
// guest must not start while the first one runs. First come, first served.
export class Slot {
  private tail: Promise<unknown> = Promise.resolve();

  // Runs `work` once every earlier use has ended. When `signal` aborts while still
  // waiting, `work` never runs and the answer is undefined.
  use<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T | undefined> {
    const turn = this.tail.then(
      () => (signal?.aborted ? undefined : work()),
      () => (signal?.aborted ? undefined : work()),
    );
    this.tail = turn.catch(() => undefined);
    return turn;
  }
}
