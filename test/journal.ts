import { RECEIPT_PREFIX } from "../src/receipt.js";

// What the service writes to its journal while `run` runs: console.error is where log() goes.
export async function journal(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

// The receipt lines among them, as journalctl --grep '^tuber_chat ' finds them.
export const receipts = (lines: string[]): string[] => lines.filter((line) => line.startsWith(`${RECEIPT_PREFIX} `));
