// Readings taken from the real services in 2026-12, kept in test/fixtures.
import type { Page } from "../src/repair/browser.js";
import type { Library } from "./fakes.js";
import { fixture } from "./sources.js";

export { fixture };

interface Recorded {
  manifest: { url: string; error: Record<string, unknown> };
}

// What reading-lite's get_diagnostics said about links that failed there.
export const FAILURES = JSON.parse(fixture("reading-lite-failures.json")) as Record<string, Recorded>;

export const NPM = "rd_QSY7FCFSZ3";
export const MEDIUM = "rd_6G4DR8KR1K";
export const HN = "rd_PY0E8DFEZS";
export const DISCOURSE = "rd_32EF0WBG8N";
export const X_POST = "rd_Y70N3KPPFN";

// Puts that failed reading in the stand-in library, and returns its address. An
// address of its own stands for another reading that failed the same way.
export function addFailed(library: Library, id: string, url = FAILURES[id]!.manifest.url): string {
  const recorded = { ...FAILURES[id]!, manifest: { ...FAILURES[id]!.manifest, url } };
  library.add({ id, status: "failed", url });
  library.diagnostics.set(id, { ...recorded, attempts: [] });
  return url;
}

export function page(url: string, body: string, contentType = "text/html", status = 200): Page {
  return { url, body, contentType, status };
}

export const ARTICLE = fixture("article-wikipedia-tittle.html");

// Hacker News's two APIs, answering from what they sent for item 44373504.
export function hnFetch(down: { algolia?: number; firebase?: number } = {}, asked: string[] = []): typeof fetch {
  const firebase = JSON.parse(fixture("hn-firebase-44373504.json")) as Record<string, unknown>;
  return (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url.startsWith("https://hn.algolia.com/")) {
      return down.algolia ? new Response("", { status: down.algolia }) : new Response(fixture("hn-algolia-44373504.json"));
    }
    if (down.firebase) return new Response("", { status: down.firebase });
    const id = /item\/(\d+)\.json$/.exec(url)![1]!;
    return Response.json(firebase[id] ?? null);
  }) as typeof fetch;
}
