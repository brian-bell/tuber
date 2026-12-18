// Run by systemd once per connection to tuber-browser.socket, with the socket as
// standard input and output: reads one address, answers with the page. It runs as
// an account that cannot read the agent's secrets. When the client closes the connection
// before the answer, the render stops and its browser is closed.
import { createInterface } from "node:readline";
import { errorText } from "../log.js";
import type { PageAnswer } from "./browser.js";
import { render } from "./render.js";

async function main(): Promise<void> {
  const controller = new AbortController();
  const lines = createInterface({ input: process.stdin });
  // The client sends one line and keeps the connection open until it has its answer, so the input ending is a stop.
  process.stdin.once("end", () => controller.abort(new Error("the client closed the connection")));
  process.stdin.once("close", () => controller.abort(new Error("the client closed the connection")));
  const address = await new Promise<string>((resolve) => {
    lines.once("line", (line) => resolve(line.trim()));
    lines.once("close", () => resolve(""));
  });
  let answer: PageAnswer;
  try {
    // The public service, by its own unit, opens only public https pages; the other opens what repair needs.
    const publicOnly = process.env.TUBER_BROWSER_PUBLIC === "1";
    answer = await render(address, process.env.TUBER_CHROMIUM ?? "/usr/bin/chromium", { publicOnly, signal: controller.signal });
  } catch (err) {
    answer = { error: errorText(err) };
  }
  process.stdout.end(JSON.stringify(answer), () => process.exit(0));
}

void main();
