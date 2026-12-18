// Run by systemd once per connection to tuber-browser.socket, with the socket as
// standard input and output: reads one address, answers with the page. It runs as
// an account that cannot read the agent's secrets.
import { createInterface } from "node:readline";
import { errorText } from "../log.js";
import { PUBLIC_PREFIX, type PageAnswer } from "./browser.js";
import { render } from "./render.js";

async function main(): Promise<void> {
  let address = "";
  for await (const line of createInterface({ input: process.stdin })) {
    address = line.trim();
    break;
  }
  let answer: PageAnswer;
  try {
    const publicOnly = address.startsWith(PUBLIC_PREFIX);
    answer = await render(publicOnly ? address.slice(PUBLIC_PREFIX.length).trim() : address, process.env.TUBER_CHROMIUM ?? "/usr/bin/chromium", publicOnly);
  } catch (err) {
    answer = { error: errorText(err) };
  }
  process.stdout.end(JSON.stringify(answer), () => process.exit(0));
}

void main();
