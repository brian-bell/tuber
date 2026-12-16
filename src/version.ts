import { readFileSync } from "node:fs";

function read(path: string): string | undefined {
  try {
    return readFileSync(new URL(path, import.meta.url), "utf8").trim();
  } catch {
    return undefined;
  }
}

export const VERSION: string = JSON.parse(read("../../package.json") ?? '{"version":"0.0.0"}').version;

// The updater writes the deployed commit beside package.json.
export const COMMIT: string = read("../../COMMIT")?.slice(0, 12) ?? "unreleased";
