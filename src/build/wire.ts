import { connect } from "node:net";

// One request line and one answer line over a service's socket, which both of
// Tuber's clients of the build services use. The service keeps working only while
// the connection is open, so leaving is how a call is ended; and because that
// call may hold a model process or a guest, the caller is told it is over only
// once the service has closed its end, or after a bounded wait for it.

export type Wire =
  | { kind: "line"; line: string }
  | { kind: "cancelled" }
  | { kind: "timeout" }
  | { kind: "failed"; reason: "missing" | "too-large" | "unterminated" | "error" };

// Set when a service may still be running although its caller has lost it: the
// next job is held back until the service's own time limit has passed.
export class TeardownHold {
  private until = 0;
  // Where the end of the hold is kept past a restart, when it is.
  constructor(private readonly store?: { read(): number; write(until: number): void }) {}
  hold(ms: number, now = Date.now()): void {
    this.until = Math.max(this.until, this.store?.read() ?? 0, now + ms);
    this.store?.write(this.until);
  }
  active(now = Date.now()): boolean {
    return now < Math.max(this.until, this.store?.read() ?? 0);
  }
}

export interface WireOptions {
  // Told when the service was left but its end was never seen, and for how long
  // it may still run.
  hold?: { on: TeardownHold; ms: number };
  // The most bytes of answer that are read.
  limit: number;
  // After which the service is left and the call is a timeout.
  timeoutMs: number;
  signal: AbortSignal;
  // How long a service that was left is given to finish before it is given up on.
  teardownMs?: number;
}

export function exchange(socketPath: string, request: string, options: WireOptions): Promise<Wire> {
  return new Promise<Wire>((resolve) => {
    if (options.signal.aborted) return resolve({ kind: "cancelled" });
    const chunks: Buffer[] = [];
    let size = 0;
    let outcome: Wire | undefined;
    let teardown: NodeJS.Timeout | undefined;
    let connected = false;
    const socket = connect(socketPath, () => {
      connected = true;
      socket.write(`${request}\n`);
    });
    // Whether the service was seen to close: only then is its guest or process known to be gone.
    let closed = false;
    const settle = () => {
      if (!closed && connected) options.hold?.on.hold(options.hold.ms);
      clearTimeout(timer);
      clearTimeout(teardown);
      options.signal.removeEventListener("abort", abort);
      socket.destroy();
      resolve(outcome ?? answered());
    };
    // Whole means exactly one line with its newline: a connection cut short, or a
    // second line, is not an answer.
    const answered = (): Wire => {
      const bytes = Buffer.concat(chunks);
      const end = bytes.indexOf(10);
      if (bytes.length === 0) return { kind: "failed", reason: "missing" };
      if (end !== bytes.length - 1) return { kind: "failed", reason: "unterminated" };
      return { kind: "line", line: bytes.subarray(0, end).toString("utf8") };
    };
    // A half-close tells the service the caller has gone while its own answer, if
    // any, can still be read; its closing is the end of its teardown.
    const leave = (why: Wire) => {
      if (outcome) return;
      outcome = why;
      socket.end();
      teardown = setTimeout(settle, options.teardownMs ?? 30_000);
    };
    const abort = () => leave({ kind: "cancelled" });
    const timer = setTimeout(() => leave({ kind: "timeout" }), options.timeoutMs);
    options.signal.addEventListener("abort", abort, { once: true });
    socket.on("data", (chunk: Buffer) => {
      if (outcome) return;
      size += chunk.length;
      if (size > options.limit) return leave({ kind: "failed", reason: "too-large" });
      chunks.push(chunk);
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      outcome ??= { kind: "failed", reason: err.code === "ENOENT" || err.code === "ECONNREFUSED" || err.code === "EACCES" ? "missing" : "error" };
      settle();
    });
    socket.on("close", () => {
      closed = true;
      settle();
    });
  });
}
