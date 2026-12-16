// Run by systemd once per connection to tuber-browser.socket, with the socket as
// standard input and output: reads one address, answers with the page. It runs as
// an account that cannot read the agent's secrets.
import { createInterface } from "node:readline";
import { errorText } from "../log.js";
import type { PageAnswer } from "./browser.js";
import { render } from "./render.js";

async function main(): Promise<void> {
  let address = "";
  for await (const line of createInterface({ input: process.stdin })) {
    address = line.trim();
    break;
  }
  let answer: PageAnswer;
  try {
    answer = await render(address, process.env.TUBER_CHROMIUM ?? "/usr/bin/chromium");
  } catch (err) {
    answer = { error: errorText(err) };
  }
  process.stdout.end(JSON.stringify(answer), () => process.exit(0));
}

void main();
