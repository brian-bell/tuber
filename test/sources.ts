// Stands in for the network and for yt-dlp with answers recorded from them.
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "../src/sources/run.js";

// Compiled tests run from dist/test; the recordings stay in the source folder.
export const fixture = (name: string) => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");

// Answers an address by the first route it contains; any other address is a 404.
export function web(routes: Record<string, string>): { fetch: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (input) => {
      const url = String(input);
      asked.push(url);
      const route = Object.keys(routes).find((part) => url.includes(part));
      return route === undefined ? new Response("not found", { status: 404 }) : new Response(routes[route]);
    },
  };
}

// yt-dlp listing a video as the recording does, then writing its caption file.
export function ytDlp(info: string, captions?: string): { run: Run; ran: string[][] } {
  const ran: string[][] = [];
  return {
    ran,
    run: async (_command, args, { cwd }) => {
      ran.push(args);
      if (args.includes("--dump-single-json")) return fixture(info);
      if (captions) {
        const language = args[args.indexOf("--sub-langs") + 1];
        await writeFile(join(cwd, `captions.${language}.vtt`), fixture(captions));
      }
      return "";
    },
  };
}

export const failing = (message: string): Run => async () => {
  throw new Error(message);
};
