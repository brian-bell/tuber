import { connect } from "node:net";

export interface Page {
  status: number;
  url: string;
  contentType: string;
  body: string;
}

export type PageAnswer = Page | { error: string };

export type Fetch = (url: string, signal?: AbortSignal) => Promise<Page>;

const TIMEOUT_MS = 100_000;
const MAX_ANSWER_BYTES = 40 * 1024 * 1024;

// With publicOnly the service refuses an address that is not https and any request, redirects and
// scripts included, that does not reach a public host; research opens pages this way.
export const PUBLIC_PREFIX = "public ";

// Pages are opened by a service of their own, so that nothing a web page runs is
// in the process that holds the tokens. One connection carries one address.
export function browserFetch(socketPath: string, options: { publicOnly?: boolean } = {}): Fetch {
  return (url, signal) =>
    new Promise<Page>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const socket = connect(socketPath, () => socket.write(`${options.publicOnly ? PUBLIC_PREFIX : ""}${url}\n`));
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
        reject(missing ? new Error("the browser service is not installed; run deploy/setup.sh again") : err);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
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
