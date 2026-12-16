// Readings taken from the real services in 2026-12, kept in test/fixtures.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Page } from "../src/repair/browser.js";
import type { Library } from "./fakes.js";

export function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)), "utf8");
}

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

// Puts that failed reading in the stand-in library, and returns its address.
export function addFailed(library: Library, id: string): string {
  const recorded = FAILURES[id]!;
  library.add({ id, status: "failed", url: recorded.manifest.url });
  library.diagnostics.set(id, { ...recorded, attempts: [] });
  return recorded.manifest.url;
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
