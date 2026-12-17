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

// Whether a launcher or an offline check may still be running. It is armed,
// and saved, before a request is sent, and cleared only once the service is seen
// to have closed, so a crash, a lost connection or a cancelled job whose row is
// already written all leave it armed until the service's own time limit passes.
export class TeardownHold {
  private until = 0;
  // Where the end of the hold is kept past a restart, when it is.
  constructor(private readonly store?: { read(): number; write(until: number): void }) {}
  // Throws when the hold cannot be saved: nothing is then sent.
  arm(ms: number, now = Date.now()): void {
    this.until = Math.max(this.until, this.store?.read() ?? 0, now + ms);
    this.store?.write(this.until);
  }
  // A failed release leaves the hold armed, which is the safe side.
  // With keepMs, the one write that ends the call's own hold leaves the hold armed for that long, so there is no moment between the two
  // where a stop would lose the record.
  release(keepMs = 0, now = Date.now()): void {
    this.until = keepMs > 0 ? now + keepMs : 0;
    try {
      this.store?.write(this.until);
    } catch {
      /* stays armed until its time passes */
    }
  }
  active(now = Date.now()): boolean {
    return now < Math.max(this.until, this.store?.read() ?? 0);
  }
}

export interface WireOptions {
  // Armed before the request is sent, for as long as the service may run, and
  // released once the service is seen to close.
  // keep: how long to stay armed after the service is seen to close, judged from what it answered; none when the answer shows it is done.
  hold?: { on: TeardownHold; ms: number; keep?: (answer: Wire) => number };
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
    try {
      options.hold?.on.arm(options.hold.ms);
    } catch {
      return resolve({ kind: "failed", reason: "error" });
    }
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
    // Once only: destroying the socket here brings its own close event, which says
    // nothing about the service.
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      // Nothing was sent unless the connection was made; otherwise the service is gone only once the peer is seen to close.
      const result = outcome ?? answered();
      if (closed || !connected) options.hold?.on.release(connected ? (options.hold.keep?.(result) ?? 0) : 0);
      clearTimeout(timer);
      clearTimeout(teardown);
      options.signal.removeEventListener("abort", abort);
      socket.destroy();
      resolve(result);
    };
    // Whole means exactly one line with its newline: a connection cut short, or a
    // second line, is not an answer.
    const answered = (): Wire => {
      const bytes = Buffer.concat(chunks);
      const end = bytes.indexOf(10);
      // Only a connection that was never made is a service that is not there; one that closed silently after the request was sent may have acted.
      if (bytes.length === 0) return { kind: "failed", reason: connected ? "error" : "missing" };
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
      closed = !settled;
      settle();
    });
  });
}
