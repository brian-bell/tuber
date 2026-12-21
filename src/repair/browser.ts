import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export interface Page {
  status: number;
  url: string;
  contentType: string;
  body: string;
  // Which way the page was read, set only by the public-only service.
  how?: "plain" | "browser";
}

export type PageAnswer = Page | { error: string };

export type Fetch = (url: string, signal?: AbortSignal) => Promise<Page>;

const TIMEOUT_MS = 100_000;
const MAX_ANSWER_BYTES = 40 * 1024 * 1024;

// The service serves two connections at once and counts each until its process has ended, a moment after the client left it.
// One more is closed at once with nothing sent, so a page asked for right after two were given up on is asked for again.
// A browser that fails as it starts closes its connection the same way, so the error names both.
const REFUSED_WITHIN_MS = 1_000;
const ASK_AGAIN_MS = 200;
const BUSY_MS = 3_000;

// Pages are opened by a service of their own, so that nothing a web page runs is
// in the process that holds the tokens. One connection carries one address.
export function browserFetch(socketPath: string): Fetch {
  return async (url, signal) => {
    const until = Date.now() + BUSY_MS;
    for (;;) {
      const page = await ask(socketPath, url, signal);
      if (page !== "refused") return page;
      if (Date.now() >= until) throw new Error("the browser is busy with other pages or cannot start");
      await delay(ASK_AGAIN_MS, undefined, { signal });
    }
  };
}

function ask(socketPath: string, url: string, signal?: AbortSignal): Promise<Page | "refused"> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const chunks: Buffer[] = [];
    let size = 0;
    const socket = connect(socketPath, () => socket.write(`${url}\n`));
    const timer = setTimeout(() => socket.destroy(new Error("the browser did not answer in time")), TIMEOUT_MS);
    // Closing the connection is what tells the service to stop rendering: it stops when its input ends.
    const stop = () => socket.destroy(new Error("stopped"));
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) socket.destroy(new Error("the page is too large"));
      else chunks.push(chunk);
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      const missing = err.code === "ENOENT" || err.code === "ECONNREFUSED" || err.code === "EACCES";
      if (missing) reject(new Error("the browser service is not installed; run deploy/setup.sh again"));
      // The service hung up; what that means is judged on close, by when it did and what it had sent.
      else if (err.code !== "ECONNRESET" && err.code !== "EPIPE") reject(err);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (size === 0 && Date.now() - started < REFUSED_WITHIN_MS) {
        resolve("refused");
        return;
      }
      let answer: PageAnswer;
      try {
        answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as PageAnswer;
      } catch {
        reject(new Error("the browser stopped without an answer"));
        return;
      }
      if ("error" in answer) reject(new Error(answer.error));
      else resolve(answer);
    });
  });
}
