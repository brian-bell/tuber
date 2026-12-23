import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { assemble, versionsOf, windowStart } from "../src/briefings/collect.js";
import { OLD_ROWS, oldRow, sourceOf, writeOldRows } from "./routine-rows.js";
import { parseFeed, readSource, SourceError } from "../src/briefings/readers.js";
import { apply, ChangeError, MAX_PROMPT, MAX_ROUTINES, newBriefing, parseDate, preview } from "../src/briefings/edit.js";
import { compose, plan, runDue, runNow, type BriefDeps } from "../src/briefings/run.js";
import { etInstant, etParts } from "../src/briefings/time.js";
import type { BriefingDef, Item } from "../src/briefings/types.js";
import { verify } from "../src/briefings/verify.js";
import { parseWriterOutput, withoutAddresses } from "../src/briefings/writer.js";
import { Ledger } from "../src/ledger.js";
import { outcomeOf, readJob, recordRun, Tally } from "../src/record.js";
import { TelegramClient } from "../src/telegram.js";
import { FakeChat, OWNER } from "./fakes.js";
import { fixture } from "./sources.js";

// Intent: the approved plan for tuber's scheduled technical briefings, part 1
// (the owner's remit: six weekly briefings, Monday to Saturday at about 7:00 AM
// New York time, official sources first, zero fabrication, repeats dropped
// against a dated log, a dated list when no write-up can be trusted, and an
// unreachable source said so). The rules these tests also keep: article text
// reaches a model only for the briefings' tool-less writer, and no provider
// falls back to another. The feeds, manifests and release lists in
// test/fixtures/briefings were recorded from the real services on 2026-12-17.

const F = (name: string) => fixture(`briefings/${name}`);
const folder = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-brief-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const ledgerIn = (t: { after: (fn: () => void) => void }) => {
  const ledger = new Ledger(join(folder(t), "ledger.sqlite"));
  t.after(() => ledger.close());
  writeOldRows(ledger, "2026-12-01");
  return ledger;
};

// The recorded answers by address; Reddit refuses this machine, as it did on the day.
const ROUTES: [string, () => Response][] = [
  ["blog.rust-lang.org/feed.xml", () => new Response(F("rust-blog-feed.xml"))],
  ["static.rust-lang.org", () => new Response(F("rust-stable-manifest.toml"))],
  ["api.github.com/repos/rust-lang/rust/releases", () => new Response(F("rust-releases.json"))],
  ["rustsec.org/feed.xml", () => new Response(F("rustsec-feed.xml"))],
  ["hn.algolia.com", () => new Response(F("hn-rust.json"))],
  ["reddit.com", () => new Response("blocked", { status: 403 })],
  ["go.dev/dl", () => new Response(F("go-dl.json"))],
  ["formulae.brew.sh/api/cask/grok-bot", () => new Response(F("cask-grok-bot.json"))],
  ["endoflife.date", () => new Response(F("eol-oracle-jdk.json"))],
];
const web: typeof fetch = async (input) => {
  const url = String(input);
  const route = ROUTES.find(([part]) => url.includes(part));
  return route ? route[1]() : new Response("not found", { status: 404 });
};

const rust = (): BriefingDef => {
  const def = oldRow("rust");
  const keep = ["rust-blog", "rust-stable", "rust-releases", "rustsec", "reddit-rust", "hn-rust"];
  return { ...def, prompt: def.scope, sources: def.sources.filter((source) => keep.includes(source.id)) };
};

// 7:05 AM on Wednesday 2026-12-23 in New York, the week after the recorded feeds.
const WEDNESDAY = new Date("2026-12-23T12:05:00.000Z");
const DAY = "2026-12-23";

interface Setup {
  ledger: Ledger;
  chat: FakeChat;
  asked: string[];
  deps: BriefDeps;
}
function setup(t: { after: (fn: () => void) => void }, writer: BriefDeps["writer"], now = WEDNESDAY, seeded = "2026-12-22"): Setup {
  const ledger = ledgerIn(t);
  ledger.setSetting("briefings_seeded", seeded);
  ledger.saveBriefing(rust());
  const chat = new FakeChat();
  const asked: string[] = [];
  const spy: typeof fetch = async (input, init) => {
    asked.push(String(input));
    return web(input, init);
  };
  return { ledger, chat, asked, deps: { ledger, chat, ownerId: OWNER, read: { fetch: spy, page: undefined }, writer, now: () => now } };
}

// The writer is told its items by number; the stand-in finds them by title.
const numberOf = (prompt: string, title: string) => {
  const line = prompt.split("\n").find((entry) => /^\[\d+\]/.test(entry) && entry.includes(title));
  assert.ok(line, `no item titled ${title}`);
  return Number(/^\[(\d+)\]/.exec(line)![1]);
};

test("a Rust briefing carries the stable manifest's version, links only fetched items, and drops what the sources do not support", async (t) => {
  const prompts: string[] = [];
  const { ledger, chat, deps } = setup(t, {
    write: async (prompt) => {
      prompts.push(prompt);
      const rustup = numberOf(prompt, "Announcing rustup 1.29.4");
      const advisory = numberOf(prompt, "RUSTSEC-2026-0688");
      return JSON.stringify({
        lead: { text: "rustup 1.29.4 is out on Dec 17.", cites: [rustup] },
        sections: [
          {
            heading: "Security",
            items: [
              { text: "RUSTSEC-2026-0688: numkeys-types was removed for malicious code.", cites: [advisory] },
              // Not in any cited item: a made-up advisory, a made-up version, a made-up date and a made-up item.
              { text: "RUSTSEC-2026-9999 affects tokio.", cites: [advisory] },
              { text: "Rust 9.9.9 is out.", cites: [rustup] },
              { text: "It shipped on Dec 3.", cites: [rustup] },
              { text: "Something from nowhere.", cites: [999] },
            ],
          },
        ],
        quiet: false,
      });
    },
  });
  const tally = new Tally();
  const result = await runDue(deps, plan(ledger, WEDNESDAY), tally);

  assert.equal(chat.sent.length, 1);
  const message = chat.sent[0]!;
  assert.equal(message.html, true);
  assert.equal(message.chatId, OWNER);
  assert.match(message.text, /^<b>Rust — Wed, Dec 23<\/b>/);
  assert.match(message.text, /rustup 1\.29\.4 is out on Dec 17\./);
  assert.match(message.text, /<a href="https:\/\/blog\.rust-lang\.org\/2026\/12\/17\/Rustup-1\.29\.4\/">Announcing rustup 1\.29\.4<\/a>/);
  assert.match(message.text, /RUSTSEC-2026-0688: numkeys-types was removed for malicious code\./);
  assert.doesNotMatch(message.text, /9999|9\.9\.9|Dec 3|nowhere/);
  // The manifest recorded 1.100.1 as stable on 2026-11-27.
  assert.match(message.text, /<b>Latest:<\/b> Rust stable 1\.100\.1 \(Nov 27\)/);
  assert.match(message.text, /<i>Not reached:<\/i> Reddit r\/rust \(refused\)/);
  // Every link in the message is the address of an item that was fetched.
  const fetched = new Set(prompts.length ? [...F("rust-blog-feed.xml").matchAll(/href="(https:\/\/[^"]+)"/g)].map((m) => m[1]!).concat(["https://rustsec.org/advisories/RUSTSEC-2026-0688.html"]) : []);
  for (const [, url] of message.text.matchAll(/<a href="([^"]+)"/g)) assert.ok(fetched.has(url!), `${url} was not fetched`);

  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Prompt: Language updates/);
  assert.deepEqual(result.counts, { sent: 1, "not-reached": 1 });
  assert.equal(outcomeOf(result), "changed");
  assert.equal(ledger.slot("rust", DAY)?.state, "sent");
  const [entry] = ledger.briefingLog("rust", "2026-01-01");
  assert.deepEqual(entry!.entry.ids, ["RUSTSEC-2026-0688"]);
  assert.ok(entry!.entry.links.includes("https://rustsec.org/advisories/RUSTSEC-2026-0688.html"));
  assert.deepEqual(entry!.entry.versions, ["Rust stable 1.100.1"]);
  // Sent once: a later poll the same day finds nothing due.
  assert.deepEqual(plan(ledger, new Date("2026-12-23T20:00:00.000Z")).due, []);
});

test("a slot opens ten minutes early, stays open until the end of its New York day, and a missed one is recorded failed", (t) => {
  const ledger = ledgerIn(t);
  const dueAt = (iso: string) => plan(ledger, new Date(iso)).due.map((d) => d.def.name);
  // Wednesday: 6:49 AM is too early, 6:50 AM is on time.
  assert.deepEqual(dueAt("2026-12-23T11:49:00.000Z"), []);
  assert.deepEqual(dueAt("2026-12-23T11:50:00.000Z"), ["rust"]);
  // 11:59 PM that evening is still inside the day; 12:00 AM Thursday is not.
  assert.deepEqual(dueAt("2026-12-24T04:59:00.000Z"), ["rust"]);
  assert.deepEqual(dueAt("2026-12-24T05:00:00.000Z"), []);
  assert.deepEqual(dueAt("2026-12-24T11:55:00.000Z"), ["claude-code"]);
  // Sunday has none.
  assert.deepEqual(dueAt("2026-12-27T15:00:00.000Z"), []);
  // Tuesday's and Wednesday's were never sent: by Thursday they are missed.
  const thursday = plan(ledger, new Date("2026-12-24T12:00:00.000Z"));
  assert.deepEqual(thursday.missed.map((m) => [m.def.name, m.day]), [["go", "2026-12-22"], ["rust", "2026-12-23"]]);
  // A day before the table was made cannot have been missed.
  assert.deepEqual(plan(ledger, new Date("2026-12-02T12:00:00.000Z")).missed, []);
});

test("a missed slot is recorded failed and makes the run partial; a poll with nothing due has nothing to record", async (t) => {
  const { ledger, chat, deps } = setup(t, { unavailable: "no model is ready" }, new Date("2026-12-24T12:00:00.000Z"), "2026-12-01");
  const work = plan(ledger, new Date("2026-12-24T12:00:00.000Z"));
  assert.deepEqual(work.due.map((d) => d.def.name), ["claude-code"]);
  const dir = folder(t);
  const result = await recordRun(dir, "briefings", (tally) => runDue(deps, { due: [], missed: work.missed }, tally));
  assert.equal(ledger.slot("rust", DAY)?.state, "failed");
  assert.equal(result.counts.missed, 2);
  assert.equal(chat.sent.length, 0);
  const read = readJob(dir, "briefings");
  assert.equal(read.state, "ok");
  assert.equal(read.state === "ok" && read.file.last.outcome, "partial");
  // Once recorded failed, the same slot is not missed again.
  assert.deepEqual(plan(ledger, new Date("2026-12-24T13:00:00.000Z")).missed, []);
});

test("with no usable model, a trial, an unreadable answer or nothing that checks out, a dated list goes out and no second model is asked", async (t) => {
  const { chat, deps, ledger } = setup(t, { unavailable: "no model is ready" });
  await runDue(deps, plan(ledger, WEDNESDAY), new Tally());
  const list = chat.sent[0]!.text;
  assert.match(list, /I could not write this one up \(no model is ready\)/);
  assert.match(list, /• Dec 17 — <a href="https:\/\/blog\.rust-lang\.org\/2026\/12\/17\/Rustup-1\.29\.4\/">Announcing rustup 1\.29\.4<\/a> \(Rust blog\)/);
  assert.match(list, /<b>Latest:<\/b> Rust stable 1\.100\.1/);
  assert.equal(ledger.briefingLog("rust", "2026-01-01")[0]!.kind, "list");

  for (const [answer, reason] of [
    ["I am sorry, I cannot do that.", /the model did not answer/],
    [JSON.stringify({ lead: { text: "Rust 7.7.7 shipped.", cites: [1] }, sections: [], quiet: false }), /nothing it wrote could be checked/],
  ] as const) {
    let calls = 0;
    const next = setup(t, { write: async () => (++calls, answer) });
    const composed = await compose(next.deps, rust());
    assert.equal(composed.kind, "list");
    assert.match(composed.html, reason);
    assert.equal(calls, 1);
  }
  let calls = 0;
  const failing = setup(t, { write: async () => { calls++; throw new Error("not sent: it could pass the trial's spending limit"); } });
  assert.equal((await compose(failing.deps, rust())).kind, "list");
  assert.equal(calls, 1);
});

test("a quiet week is one line, asks no model, and still carries the version line and what was not reached", async (t) => {
  const { deps } = setup(t, { write: async () => assert.fail("the model must not be asked about nothing") }, new Date("2026-12-30T12:05:00.000Z"));
  // Three weeks on, nothing in the recorded feeds falls in the window.
  const composed = await compose(deps, { ...rust(), sources: rust().sources.filter((s) => s.id !== "hn-rust" && s.id !== "rustsec" && s.id !== "rust-blog") });
  assert.equal(composed.kind, "briefing");
  assert.match(composed.html, /Quiet — nothing new in Rust since Dec 23\./);
  assert.match(composed.html, /<b>Latest:<\/b> Rust stable 1\.100\.1/);
  assert.match(composed.html, /Not reached:<\/i> Reddit r\/rust \(refused\)/);
});

test("the verifier keeps a claim only when its numbers, dates and advisory ids are in the items it cites", () => {
  const item = (n: number, title: string, text: string, date?: string): Item => ({ n, source: "s", official: true, title, url: `https://example.com/${n}`, text, ...(date ? { date } : {}) });
  const items = [item(1, "Release 2.4.1", "Fixes CVE-2026-1234 in the parser.", "2026-12-12T15:00:00Z"), item(2, "Other", "Nothing numeric.")];
  const claim = (text: string, cites: number[]) => ({ text, cites });
  const out = verify(
    {
      lead: claim("Version 2.4.1 fixes CVE-2026-1234, released Dec 12.", [1]),
      sections: [
        {
          heading: "  What changed ",
          items: [
            claim("Version 2.4.2 exists.", [1]),
            claim("CVE-2026-4321 is open.", [1]),
            claim("Released 2026-12-11.", [1]),
            claim("Released 2026-12-12 (ET morning).", [1]),
            claim("Cited from the wrong item: 2.4.1.", [2]),
            claim("No citation.", []),
            claim("Cites a ghost.", [1, 5]),
          ],
        },
        { heading: "Empty", items: [claim("v9.9", [2])] },
      ],
      quiet: false,
    },
    items,
  );
  assert.equal(out.lead?.text, "Version 2.4.1 fixes CVE-2026-1234, released Dec 12.");
  assert.deepEqual(out.lead?.links, [{ label: "Release 2.4.1", url: "https://example.com/1" }]);
  assert.deepEqual(out.sections.map((s) => [s.heading, s.items.map((i) => i.text)]), [["What changed", ["Released 2026-12-12 (ET morning)."]]]);
  assert.equal(out.dropped, 7);
});

test("the writer's JSON is read from a fence and refused when it is not in the agreed shape", () => {
  assert.equal(parseWriterOutput('```json\n{"lead":{"text":"a","cites":[1]},"sections":[],"quiet":true}\n```').quiet, true);
  assert.throws(() => parseWriterOutput("no json here"), /did not return JSON/);
  assert.throws(() => parseWriterOutput('{"sections": "x"}'), /agreed shape/);
});

test("readers turn the recorded feeds and services into items, with refusals told apart from failures", async () => {
  const feed = parseFeed(F("rust-blog-feed.xml"), "https://blog.rust-lang.org/feed.xml");
  assert.equal(feed[0]!.title, "Announcing rustup 1.29.4");
  assert.equal(feed[0]!.url, "https://blog.rust-lang.org/2026/12/17/Rustup-1.29.4/");
  assert.equal(feed[0]!.date, "2026-12-17T12:00:00.000Z");
  assert.match(feed[0]!.text, /new point release of rustup/);

  const deps = { fetch: web, page: undefined, since: new Date("2026-12-10T00:00:00.000Z") };
  const source = sourceOf;
  const releases = await readSource(source("rust-releases"), deps);
  assert.equal((await readSource({ ...source("rust-releases"), version: "Rust" }, deps))[0]!.version?.value, "1.100.1");
  assert.equal(releases[0]!.url, "https://github.com/rust-lang/rust/releases/tag/1.100.1");
  const manifest = await readSource(source("rust-stable"), deps);
  assert.deepEqual([manifest[0]!.version?.value, manifest[0]!.date], ["1.100.1", "2026-11-27T12:00:00.000Z"]);
  assert.equal((await readSource(source("go-dl"), deps))[0]!.version?.value, "1.27.5");
  assert.equal((await readSource(source("grok-bot-cask"), deps))[0]!.version?.value, "1.12.1");
  const jdk = await readSource(source("jdk-versions"), deps);
  assert.deepEqual(jdk.map((entry) => entry.version), [{ label: "JDK GA", value: "27" }, { label: "JDK LTS", value: "25" }]);
  assert.match((await readSource(source("hn-rust"), deps))[0]!.url, /^https:\/\/news\.ycombinator\.com\/item\?id=\d+$/);

  await assert.rejects(readSource(source("reddit-rust"), deps), (err: unknown) => err instanceof SourceError && err.refused && err.message === "HTTP 403");
  await assert.rejects(readSource(source("rust-rfcs"), deps), (err: unknown) => err instanceof SourceError && !err.refused && err.message === "HTTP 404");
  await assert.rejects(readSource({ ...source("rust-blog"), url: "http://blog.rust-lang.org/feed.xml" }, deps), /not an https address/);
  await assert.rejects(readSource(source("go-vuln"), deps), /browser service is not installed/);
});

test("a web page is read only through the browser service", async () => {
  const body = `<html><head><title>Go 1.27.5 released</title></head><body><article><h1>Go release history</h1><p>${"go1.27.5 (released 2026-12-02) includes security fixes to the net/http package. ".repeat(12)}</p></article></body></html>`;
  const asked: string[] = [];
  const deps = {
    fetch: (async () => assert.fail("a page must not be fetched in this process")) as unknown as typeof fetch,
    page: async (url: string) => (asked.push(url), { status: 200, url, contentType: "text/html", body }),
    since: new Date(),
  };
  const items = await readSource({ id: "p", label: "Go release history", kind: "html", url: "https://go.dev/doc/devel/release", official: true }, deps);
  assert.deepEqual(asked, ["https://go.dev/doc/devel/release"]);
  assert.match(items[0]!.text, /go1\.27\.5 \(released 2026-12-02\)/);
  const refused = { ...deps, page: async (url: string) => ({ status: 403, url, contentType: "text/html", body: "blocked" }) };
  await assert.rejects(readSource({ id: "p", label: "x", kind: "html", url: "https://x.ai/changelog/bot", official: true }, refused), (e: unknown) => e instanceof SourceError && e.refused);
});

test("an item the log already gave is dropped, a version fact stays, and the window reaches three days back", () => {
  const since = new Date("2026-12-10T12:00:00.000Z");
  const outcomes = [
    {
      source: { id: "a", label: "Blog", kind: "feed" as const, url: "https://example.com/feed", official: true },
      items: [
        { title: "Old and logged", url: "https://example.com/1", date: "2026-12-11T00:00:00.000Z", text: "x" },
        { title: "Just before", url: "https://example.com/2", date: "2026-12-08T00:00:00.000Z", text: "x" },
        { title: "Long before", url: "https://example.com/3", date: "2026-12-01T00:00:00.000Z", text: "x" },
        { title: "Fresh", url: "https://example.com/4", date: "2026-12-12T00:00:00.000Z", text: "x" },
        { title: "Stable is 1.0", url: "https://example.com/v", text: "x", version: { label: "Tool", value: "1.0" } },
      ],
    },
    { source: { id: "b", label: "Forum", kind: "reddit" as const, url: "https://example.com/r", official: false, optional: true }, items: [], error: new SourceError("HTTP 403", true) },
    { source: { id: "c", label: "Core feed", kind: "feed" as const, url: "https://example.com/c", official: true }, items: [], error: new SourceError("timed out") },
  ];
  const log = [{ name: "x", day: "d", sentAt: "2026-12-10T12:00:00.000Z", kind: "briefing" as const, entry: { lead: "", versions: ["Tool 1.0"], links: ["https://example.com/1", "https://example.com/v"], ids: [] } }];
  const result = assemble(outcomes, since, log);
  assert.deepEqual(result.items.map((i) => [i.n, i.title, i.before ?? false]), [[1, "Stable is 1.0", false], [2, "Fresh", false], [3, "Just before", true]]);
  assert.match(result.items[0]!.text, /Unchanged since the last briefing/);
  assert.deepEqual(result.notReached, ["Forum (refused)", "Core feed (timed out)"]);
  // Only the core feed, which should have answered, counts against the run.
  assert.deepEqual(result.failed, ["Core feed"]);
  assert.deepEqual(versionsOf(result.items), [{ label: "Tool", value: "1.0" }]);
});

test("the window runs from the last briefing but never further back than eight days", () => {
  const now = new Date("2026-12-17T12:00:00.000Z");
  assert.equal(windowStart("2026-12-10T12:05:00.000Z", now).toISOString(), "2026-12-10T12:05:00.000Z");
  assert.equal(windowStart("2026-11-01T00:00:00.000Z", now).toISOString(), "2026-12-09T12:00:00.000Z");
  assert.equal(windowStart(null, now).toISOString(), "2026-12-10T12:00:00.000Z");
});

test("the six rows from before routines are read with the schedule they had, and the Grok Build naming rule moves into the grok prompt", (t) => {
  const ledger = ledgerIn(t);
  assert.deepEqual(ledger.briefings().map((b) => [b.name, b.days, b.time, b.enabled]), [
    ["java", [1], "07:00", true], ["go", [2], "07:00", true], ["rust", [3], "07:00", true], ["claude-code", [4], "07:00", true], ["grok", [5], "07:00", true], ["codex", [6], "07:00", true],
  ]);
  const go = ledger.briefings().find((b) => b.name === "go")!;
  assert.equal(go.prompt, oldRow("go").scope);
  const claudeSources = ledger.briefings().find((b) => b.name === "claude-code")!.sources.map((s) => s.url);
  assert.ok(claudeSources.some((url) => url.includes("anthropics/claude-code/releases")));
  const grok = ledger.briefings().find((b) => b.name === "grok")!;
  assert.equal(grok.prompt, `${oldRow("grok").scope} Always call Grok Build by that name, never Cursor.`);
  assert.equal(grok.sources[0]!.url, "https://x.ai/changelog/bot");
  // Another pass changes nothing, and the owner's later changes stay.
  ledger.migrateRoutines();
  assert.equal(ledger.briefings().find((b) => b.name === "grok")!.prompt, grok.prompt);
  ledger.saveBriefing({ ...rust(), time: "08:00" });
  assert.equal(ledger.briefings().find((b) => b.name === "rust")!.time, "08:00");
  assert.equal(ledger.briefings().length, OLD_ROWS.length);
  assert.equal(ledger.setting("briefings_seeded"), "2026-12-01");
});

test("slots follow New York time through the clock change", () => {
  assert.equal(etInstant("2026-12-17", "07:00").toISOString(), "2026-12-17T12:00:00.000Z");
  assert.equal(etInstant("2026-07-15", "07:00").toISOString(), "2026-07-15T11:00:00.000Z");
  // Daylight time began on 2026-03-08.
  assert.equal(etInstant("2026-03-09", "07:00").toISOString(), "2026-03-09T11:00:00.000Z");
  assert.equal(etInstant("2026-03-07", "07:00").toISOString(), "2026-03-07T12:00:00.000Z");
  assert.deepEqual(etParts(new Date("2026-12-18T04:59:00.000Z")), { date: "2026-12-17", minutes: 23 * 60 + 59, weekday: 4 });
});

test("brief run sends one briefing now and serves today's open slot so the timer does not repeat it", async (t) => {
  const { ledger, chat, deps } = setup(t, { unavailable: "no model is ready" });
  const result = await runNow(deps, ledger.briefings().find((def) => def.name === "rust")!, new Tally());
  assert.equal(chat.sent.length, 1);
  assert.equal(ledger.slot("rust", DAY)?.state, "sent");
  assert.equal(result.slots?.find((s) => s.name === "rust")?.lastSent, WEDNESDAY.toISOString());
  assert.deepEqual(plan(ledger, WEDNESDAY).due, []);
});

test("a send that fails is tried again at the next poll, and the owner is told once the attempts run out", async (t) => {
  const { ledger, deps, chat } = setup(t, { unavailable: "no model is ready" });
  const sentTo: string[] = [];
  const broken = {
    sendMessage: async (_id: number, text: string, options?: { plain?: boolean; html?: boolean }) => {
      if (options?.html) throw new Error("Telegram sendMessage: HTTP 502");
      sentTo.push(text);
      return 1;
    },
  };
  const flaky = { ...deps, chat: broken };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(runDue(flaky, plan(ledger, WEDNESDAY), new Tally()), /no briefing could be sent/);
    assert.equal(ledger.slot("rust", DAY)?.state, attempt < 3 ? "trying" : "failed");
  }
  assert.deepEqual(sentTo, ["The Rust briefing for Wed, Dec 23 was not sent: Telegram sendMessage: HTTP 502"]);
  assert.equal(ledger.briefingLog("rust", "2026-01-01").length, 0);
  assert.equal(chat.sent.length, 0);
});

test("Telegram receives a briefing's HTML exactly as made, and plain text is still never read as markup", async () => {
  const bodies: Record<string, unknown>[] = [];
  const client = new TelegramClient("https://telegram.test", "123:abc", async (_url, init) => {
    bodies.push(JSON.parse(String(init!.body)));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
  });
  await client.sendMessage(OWNER, '<b>Rust</b> — <a href="https://example.com/?a=1&amp;b=2">x</a>', { html: true });
  await client.sendMessage(OWNER, "<b>not bold</b>", { plain: true });
  assert.deepEqual(bodies.map((b) => [b.text, b.parse_mode ?? null]), [
    ['<b>Rust</b> — <a href="https://example.com/?a=1&amp;b=2">x</a>', "HTML"],
    ["<b>not bold</b>", null],
  ]);
});

test("tuber-run lets another account run brief, and still refuses what it never allowed", () => {
  const script = new URL("../../deploy/tuber-run", import.meta.url).pathname;
  const run = (...args: string[]) => spawnSync("sh", [script, ...args], { encoding: "utf8" });
  assert.equal(run("bot").status, 2);
  assert.match(run("bot").stderr, /brief due\|run <name>\|list/);
  // Past the usage check it goes on to the service's own folder, which a test machine lacks.
  assert.notEqual(run("brief", "list").status, 2);
});

// Intent: the routines plan (TUBE-123) says a row written by this release is read by the
// previous one, a slot sent today is not sent again, and a one-date routine turns off after its day.
test("a routine as written now still has the old fields the previous release reads, with the prompt as its scope", (t) => {
  const ledger = ledgerIn(t);
  const made = newBriefing({ name: "stretch", title: "Stretch", days: [3], time: "09:00", prompt: "Remind me to stretch", sources: [], today: "2026-12-23" });
  ledger.saveBriefing({ ...made, date: "2026-12-30", days: [3] });
  // A caller that changes the prompt and leaves a stale scope still writes the words the previous release reads.
  ledger.saveBriefing({ ...ledger.briefings().find((def) => def.name === "go")!, time: "08:30", prompt: "Go news, short", scope: "stale" });

  // What the previous release's reader took from a row: these fields, as these types.
  const previous = (name: string) => {
    const row = ledger.database.prepare("SELECT definition FROM briefings WHERE name = ?").get(name)!;
    return JSON.parse(String(row.definition)) as { name: string; title: string; days: number[]; time: string; enabled: boolean; scope: string; sources: unknown[] };
  };
  const go = previous("go");
  assert.deepEqual([go.days, go.time, go.enabled, go.scope, go.sources.length], [[2], "08:30", true, "Go news, short", oldRow("go").sources.length]);
  const stretch = previous("stretch");
  assert.deepEqual([stretch.name, stretch.title, stretch.days, stretch.time, stretch.enabled, stretch.scope, stretch.sources], ["stretch", "Stretch", [3], "09:00", true, "Remind me to stretch", []]);
});

test("a slot already sent today is not sent again, and the two days before a routine was made are not marked missed", (t) => {
  const ledger = ledgerIn(t);
  ledger.saveBriefing(newBriefing({ name: "stretch", title: "Stretch", days: [0, 1, 2, 3, 4, 5, 6], time: "07:00", prompt: "Remind me to stretch", sources: [], today: DAY }));
  assert.deepEqual(plan(ledger, WEDNESDAY).due.map((d) => d.def.name), ["rust", "stretch"]);
  assert.deepEqual(plan(ledger, WEDNESDAY).missed.filter((m) => m.def.name === "stretch"), []);

  ledger.setSlot("stretch", DAY, "sent", 1, WEDNESDAY.toISOString());
  const later = plan(ledger, new Date("2026-12-23T20:00:00.000Z"));
  assert.deepEqual(later.due.map((d) => d.def.name), ["rust"]);
  assert.deepEqual(later.missed.filter((m) => m.def.name === "stretch"), []);
  // A row made before routines has no creation day, so its two days before still count.
  assert.deepEqual(plan(ledger, new Date("2026-12-24T12:00:00.000Z")).missed.map((m) => m.def.name), ["go", "rust"]);
});

test("a routine for one date is due on that date only, goes out once and then turns itself off", async (t) => {
  const { ledger, chat, deps } = setup(t, { write: async () => "Stand up and stretch.\n\nSee https://example.org/x." });
  ledger.saveBriefing({ ...newBriefing({ name: "stretch", title: "Stretch", days: [3], time: "07:00", date: DAY, prompt: "Remind me to stretch", sources: [], today: "2026-12-22" }) });
  const due = (iso: string) => plan(ledger, new Date(iso)).due.filter((d) => d.def.name === "stretch").length;
  assert.equal(due("2026-12-22T12:05:00.000Z"), 0);
  assert.equal(due("2026-12-23T12:05:00.000Z"), 1);

  await runDue(deps, plan(ledger, WEDNESDAY), new Tally());

  const html = chat.sent.filter((message) => message.text.includes("Stretch"));
  assert.equal(html.length, 1);
  assert.match(html[0]!.text, /Stand up and stretch\./);
  assert.doesNotMatch(html[0]!.text, /example\.org/);
  assert.equal(ledger.briefings().find((def) => def.name === "stretch")!.enabled, false);
  assert.equal(due("2026-12-23T20:00:00.000Z"), 0);
  assert.deepEqual(plan(ledger, new Date("2026-12-25T12:00:00.000Z")).missed.filter((m) => m.def.name === "stretch"), []);
});

test("a routine with no sources is not sent when no model is ready, and the failure is retried", async (t) => {
  const { ledger, chat, deps } = setup(t, { unavailable: "no model is ready" });
  ledger.saveBriefing(newBriefing({ name: "stretch", title: "Stretch", days: [3], time: "07:00", prompt: "Remind me to stretch", sources: [], today: "2026-12-22" }));

  await assert.rejects(runDue({ ...deps }, { due: plan(ledger, WEDNESDAY).due.filter((d) => d.def.name === "stretch"), missed: [] }, new Tally()), /no briefing could be sent/);

  assert.equal(chat.sent.length, 0);
  assert.equal(ledger.slot("stretch", DAY)?.state, "trying");
});

test("web addresses are taken out of what a routine with no sources wrote", () => {
  assert.equal(withoutAddresses("Read https://example.org/a?b=1 now, or www.example.com/x, or example.net/path."), "Read now, or, or.");
  assert.equal(withoutAddresses("Stretch every hour (see example.dev)."), "Stretch every hour.");
  assert.equal(withoutAddresses("Version 1.2.3 of node.js is out."), "Version 1.2.3 of node.js is out.");
});

test("a routine's limits: 4,000 characters of prompt, 20 routines, a date that has not passed", (t) => {
  const ledger = ledgerIn(t);
  const draft = (name: string, prompt = "Remind me", date?: string) => ({ kind: "add" as const, def: newBriefing({ name, days: [3], time: "07:00", prompt, sources: [], today: DAY, ...(date ? { date } : {}) }) });
  assert.equal(MAX_PROMPT, 4_000);
  assert.throws(() => preview(ledger, { kind: "prompt", name: "go", prompt: "x".repeat(MAX_PROMPT + 1) }, WEDNESDAY), /Keep the prompt to 4,000 characters; this one has 4,001\./);
  assert.equal(preview(ledger, { kind: "prompt", name: "go", prompt: "x".repeat(MAX_PROMPT) }, WEDNESDAY).change.kind, "prompt");
  assert.throws(() => preview(ledger, draft("long", "y".repeat(MAX_PROMPT + 1)), WEDNESDAY), /Keep the prompt to 4,000 characters/);
  assert.throws(() => preview(ledger, draft("late", "Remind me", "2026-12-22"), WEDNESDAY), /already passed/);
  for (let n = ledger.briefings().length; n < MAX_ROUTINES; n++) apply(ledger, draft(`r${String.fromCharCode(97 + n)}`), WEDNESDAY);
  assert.equal(ledger.briefings().length, MAX_ROUTINES);
  assert.throws(() => preview(ledger, draft("onemore"), WEDNESDAY), (err: unknown) => err instanceof ChangeError && /already 20 routines/.test(err.message));
});

test("one-off dates are read as words, never from the past", () => {
  const now = WEDNESDAY;
  assert.equal(parseDate("2026-12-25", now), "2026-12-25");
  assert.equal(parseDate("2026-02-30", now), null);
  assert.equal(parseDate("tomorrow", now), "2026-12-24");
  assert.equal(parseDate("today", now), DAY);
  assert.equal(parseDate("dec 25", now), "2026-12-25");
  assert.equal(parseDate("December 2nd", now), "2027-12-02");
  assert.equal(parseDate("friday", now), "2026-12-25");
  assert.equal(parseDate("wednesday", now), "2026-12-30");
  assert.equal(parseDate("someday", now), null);
});
