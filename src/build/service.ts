import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mintPermit } from "../publish/permit.js";
import { patchSha256 } from "../publish/patch.js";
import type { PublisherClient } from "../publish/client.js";
import { PREVIEW_PIECES, PREVIEW_PIECE_CHARS, PUBLISH_WAIT_MS } from "../publish/limits.js";
import { readPatch } from "../publish/patch.js";
import type { PublishReply } from "../publish/publisher.js";
import { errorText, log, redact } from "../log.js";
import type { Chat } from "../telegram.js";
import type { Admission } from "../receipt.js";
import { EDITS_JSON_SCHEMA, parseEdits, patchDigest, renderPatch, skillPath, type Edits } from "./edits.js";
import { cleanDiagnostics, editsDigest, type Checker } from "./check.js";
import type { Launcher } from "./clients.js";
import type { TeardownHold } from "./wire.js";
import { BUILD_LIMITS } from "./limits.js";
import { firstPrompt, repairPrompt } from "./prompt.js";
import { PILOT_BUILD_CALLS, type Pilot } from "./pilot.js";
import { PUBLISH_BUSY_MS, type BuildQueue, type Job } from "./queue.js";
import { Slot } from "./slot.js";

export interface BuildDeps {
  queue: BuildQueue;
  launcher: Launcher;
  checker: Checker;
  chat: Chat;
  // Private patches are written here, one folder for each job.
  stateDir: string;
  // The job's whole time; the limit unless a test shortens it.
  wallMs?: number;
  // The release's own skills: examples to show Claude and slugs a build must not reuse.
  skillsDir: string;
  // The commit of main the offline check's image is pinned to by the rollout; a
  // check that reports another is not a check of this release's tree.
  base: string;
  // How long the first wait is before a terminal write that failed is tried again.
  retryMs?: number;
  // Set for a rollout's pilot: one job, asked for by its time, with the calls the pilot leaves it.
  pilot?: Pilot;
  // Set by the clients when a service was lost with its end unseen; nothing starts meanwhile.
  hold?: TeardownHold;
  // Whether a publisher, and the offline check it asked for, may still be running after it was lost. Read whether or not publication is on
  // now, since a restart with it off must not forget a checker that is still stopping.
  publishHold?: TeardownHold;
  now?: () => number;
  // Publication of a checked patch as a draft; absent when it is off.
  publish?: {
    client: PublisherClient;
    // Shared with the publisher, which checks every permit made with it.
    key: string;
    repo: string;
  };
}

const plain = { plain: true } as const;


// What the owner asks of the build route, and the loop that runs one job at a
// time. Nothing here publishes: the end of a job is a checked patch kept
// privately on this machine.
// The text in pieces a message can hold, never cut between the two halves of a character outside the basic plane.
export function messagePieces(text: string, size = PREVIEW_PIECE_CHARS): string[] {
  const pieces: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces;
}

export class BuildService {
  private readonly running = new Map<string, AbortController>();
  // The checker is used by one build or one publication at a time.
  private readonly slot: Slot;
  // Publications asked for and not yet ended, including those still waiting for the checker.
  private readonly publishing = new Set<string>();

  constructor(private readonly deps: BuildDeps) {
    this.slot = new Slot(() => {
      const now = (deps.now ?? Date.now)();
      return Boolean(deps.hold?.active(now) || deps.publishHold?.active(now));
    });
  }

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get callLimit(): number {
    return this.deps.pilot ? PILOT_BUILD_CALLS : BUILD_LIMITS.calls;
  }

  private slugs(): string[] {
    try {
      return readdirSync(this.deps.skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  }

  // `observe` is told how the request was admitted, in fixed words, for the journal; the answer is for the owner.
  submit(input: { source: string; ownerId: number; chatId: number; ask: string }, observe: (reason: Admission) => void = () => {}): string {
    const { pilot } = this.deps;
    if (pilot && this.now >= pilot.until && !this.deps.queue.handled(input.source)) {
      observe("pilot_expired");
      return "The time for the pilot's one build has passed, so nothing was queued.";
    }
    // Saved before the owner is told: a restart must find the job.
    const queued = this.deps.queue.enqueue(input, this.now, pilot?.id);
    if (queued.kind === "used") {
      observe("pilot_used");
      return `The pilot's one build was already used. ${this.describe(queued.job)}`;
    }
    if (queued.kind === "full") {
      observe("queue_full");
      return `${BUILD_LIMITS.waiting} builds are already waiting. Cancel one with /build cancel <id>, or wait for one to finish.`;
    }
    const { job } = queued;
    // A redelivered message whose job has ended is answered with how it ended.
    if (queued.kind === "existing" && job.state !== "queued" && job.state !== "running") {
      observe("replayed_ended");
      return `That message was already handled. ${this.describe(job)}`;
    }
    observe(queued.kind === "existing" ? "replayed" : "queued");
    const same = queued.kind === "existing" ? "That request is already queued as " : "Queued as ";
    return `${same}${job.id}. Claude Code will write a skill and it will be checked offline; nothing is published. /build status ${job.id} shows how it is going, /build cancel ${job.id} stops it.`;
  }

  status(id: string, ownerId: number): string {
    const job = this.deps.queue.get(id, ownerId);
    if (!job) return `I have no build ${id}.`;
    return this.describe(job);
  }

  private describe(job: Job): string {
    const calls = `${job.calls} of ${this.callLimit} Claude calls used`;
    switch (job.state) {
      case "queued": {
        const at = this.deps.queue.nextStart(this.now);
        return at > this.now
          ? `${job.id} is waiting: two builds have already started in the last day. It can start in about ${Math.ceil((at - this.now) / 3_600_000)} hours.`
          : `${job.id} is waiting for its turn.`;
      }
      case "running":
        return `${job.id} is running; ${calls}.`;
      case "checked": {
        const kept = `${job.id} is done: a checked patch is kept on this machine (sha256 ${job.digest?.slice(0, 16)}, checked against main at ${job.base?.slice(0, 12)}).`;
        const publication = this.deps.queue.publication(job.id);
        if (publication?.state === "published") return `${kept} A draft pull request was opened: ${publication.url} ${calls}.`;
        if (this.publishing.has(job.id) && publication?.state !== "sending") return `${kept} Publishing is waiting for its turn at the offline check${publication?.url ? `; a branch was last seen public, ${publication.url}` : ""}. ${calls}.`;
        if (publication?.state === "branch") return `${kept} A branch is public on GitHub, ${publication.url}, with no draft pull request yet. ${calls}.`;
        // Past the window in which a send is still held, a row left "sending" is a send whose end was never seen.
        if (publication?.state === "sending" && this.now - publication.updatedAt >= PUBLISH_BUSY_MS) return `${kept} Publishing was started and its end was never seen, so its result is not known${publication.url ? `; a branch was last seen public, ${publication.url}` : "; a branch may be public"}. Asking to publish again reads GitHub first. ${calls}.`;
        if (publication?.state === "sending") return `${kept} Publishing is in progress now${publication.url ? `; a branch was last seen public, ${publication.url}` : ""}. ${calls}.`;
        if (publication?.state === "last-seen") return `${kept} A branch was last seen public, ${publication.url}, and the latest try could not confirm what is there now. ${calls}.`;
        if (publication?.state === "unknown") return `${kept} Publishing was tried and its result is not known; ${publication.url ? `its branch is public, ${publication.url}, and whether a draft exists is not known` : "a branch may be public"}. ${calls}.`;
        if (!this.deps.publish) return `${kept} Nothing is published. ${calls}.`;
        // The command to publish is in the last message of the preview, not here.
        return `${kept} Nothing is public yet. /build diff ${job.id} shows the whole patch, and its last message says how to publish it. ${calls}.`;
      }
      case "cancelled":
        return `${job.id} was cancelled; ${calls}.`;
      case "failed":
      case "stopped":
        return `${job.id} ${job.state === "stopped" ? "was stopped" : "failed"}: ${job.reason} ${calls}.`;
    }
  }

  cancel(id: string, ownerId: number, observe: (reason: Admission) => void = () => {}): string {
    const result = this.deps.queue.cancel(id, ownerId, this.now);
    if (result.kind === "unknown") {
      observe("cancel_unknown");
      return `I have no build ${id}.`;
    }
    if (result.kind === "finished") {
      observe("cancel_ended");
      return `${id} had already ended. ${this.describe(result.job)}`;
    }
    observe("cancelled");
    if (result.wasRunning) this.running.get(id)?.abort();
    return `${id} is cancelled.`;
  }

  // The owner's own patch, for them to read on this machine.
  patchPath(id: string): string {
    return join(this.deps.stateDir, "builds", id, "patch.diff");
  }

  // The checked patch, in pieces a message can hold, for the owner to read before it is public. The last
  // message is the one that offers to publish it; `previewable` says the whole patch is in the messages,
  // so that once the last one is sent the owner has been shown exactly what would be published.
  diff(id: string, ownerId: number): { messages: string[]; previewable: boolean } {
    const job = this.deps.queue.get(id, ownerId);
    if (!job || job.state !== "checked") return { messages: [`I have no checked build ${id}.`], previewable: false };
    const patch = this.readKept(job);
    if (patch === undefined) return { messages: [`The patch for ${id} is no longer here or is not the one that was checked.`], previewable: false };
    // A secret the bot knows is never put in a message, and so is never part of what is shown or published.
    if (redact(patch) !== patch) return { messages: [`${id}'s patch holds text that looks like one of my secrets, so I will not show or publish it.`], previewable: false };
    const pieces = messagePieces(patch);
    const head = `${id}: ${patch.length} characters in ${pieces.length} messages, sha256 ${job.digest}`;
    const publishable = this.deps.publish !== undefined && readPatch(patch).ok && pieces.length <= PREVIEW_PIECES;
    if (!publishable) return { messages: [head, ...pieces], previewable: false };
    return {
      messages: [head, ...pieces, `That was the whole patch. /build publish ${id} ${job.digest!.slice(0, 8)} opens one draft pull request from exactly this, and nothing more.`],
      previewable: true,
    };
  }

  // Called once the last message of a preview was sent.
  previewShown(id: string, ownerId: number, messageId: number): void {
    const job = this.deps.queue.get(id, ownerId);
    if (job?.state === "checked" && job.digest) this.deps.queue.recordPreview(id, job.digest, messageId, this.now);
  }

  // The kept patch, only if it is still the bytes that were checked.
  private readKept(job: Job): string | undefined {
    try {
      const patch = readFileSync(this.patchPath(job.id), "utf8");
      return job.digest && patchSha256(patch) === job.digest ? patch : undefined;
    } catch {
      return undefined;
    }
  }

  // The owner's typed confirmation: the first characters of the digest of the patch
  // they were shown whole. Nothing but a draft pull request can come of it.
  // Answers at once with what the owner is told now, or with the work to run after.
  private prepare(id: string, ownerId: number, digest: string, messageId: number, stop?: AbortSignal): string | { job: Job; patch: string; run: () => Promise<string> } {
    const publication = this.deps.publish;
    if (!publication) return "Publishing is off on this install.";
    const job = this.deps.queue.get(id, ownerId);
    if (!job || job.state !== "checked" || !job.digest || !job.base) return `I have no checked build ${id}.`;
    if (!job.digest.startsWith(digest)) return `That is not the start of ${id}'s digest. /build diff ${id} shows it.`;
    // The approved choice is to confirm the checked diff: this one has to have been shown, whole, first.
    if (!this.deps.queue.previewed(id, job.digest, messageId)) return `You have not been shown ${id}'s patch yet. /build diff ${id} shows it, and its last message says how to publish it.`;
    const patch = this.readKept(job);
    if (patch === undefined) return `The patch for ${id} is no longer here or is not the one that was checked, so nothing was sent.`;
    if (redact(patch) !== patch) return `${id}'s patch holds text that looks like one of my secrets, so nothing was sent.`;
    const existing = this.deps.queue.publication(id);
    if (existing?.state === "published") return `${id} already has its draft pull request: ${existing.url}`;
    // The same window as beginPublish's, asked before the owner is told anything started.
    if (this.publishing.has(id) || (existing?.state === "sending" && this.now - existing.updatedAt < PUBLISH_BUSY_MS)) return `${id} is being published now; ask again in a few minutes.`;
    this.publishing.add(id);
    // Its turn at the checker comes after every earlier use; the permit is made only once it has come.
    const run = () =>
      this.slot
        .use(stop, () => this.send(job, patch, stop))
        .then((text) => text ?? `Publishing ${id} did not start because the service was stopping; nothing was sent. Ask again once it is back.`)
        .finally(() => this.publishing.delete(id));
    return { job, patch, run };
  }

  // The same, run to its end: what the owner is finally told.
  async publish(id: string, ownerId: number, digest: string, messageId: number, stop?: AbortSignal): Promise<string> {
    const prepared = this.prepare(id, ownerId, digest, messageId, stop);
    return typeof prepared === "string" ? prepared : prepared.run();
  }

  // The owner's chat is not held while the recheck runs: they are told at once that it started, and again when it ends.
  startPublish(id: string, ownerId: number, digest: string, messageId: number, stop?: AbortSignal): { told: string; begin?: () => Promise<void> } {
    const prepared = this.prepare(id, ownerId, digest, messageId, stop);
    if (typeof prepared === "string") return { told: prepared };
    const { job } = prepared;
    const told = `Publishing ${job.id} has started. The offline check runs again first, which can take up to about ${Math.ceil(PUBLISH_BUSY_MS / 60_000) - 1} minutes, after other checks have finished. I will message you when it ends; /build status ${job.id} shows where it is.`;
    // Begun by the caller once `told` was sent, so the owner reads the two messages in order.
    const begin = () =>
      prepared
        .run()
        .catch((err) => {
          log(`publish ${job.id} failed: ${errorText(err)}`);
          return `The result of publishing ${job.id} is not known (it could not be completed). Asking again reads GitHub first and never opens a second draft.`;
        })
        .then((text) => this.tell(job, text));
    return { told, begin };
  }

  private async send(job: Job, patch: string, stop?: AbortSignal): Promise<string> {
    const publication = this.deps.publish!;
    const id = job.id;
    const ownerId = job.ownerId;
    // A secret may have been registered while this waited its turn.
    if (redact(patch) !== patch) return `${id}'s patch holds text that looks like one of my secrets, so nothing was sent.`;
    const begun = this.deps.queue.beginPublish(id, this.now);
    if (begun.kind === "published") return `${id} already has its draft pull request: ${begun.url}`;
    if (begun.kind === "busy") return `${id} is being published now; ask again in a few minutes.`;
    let reply: PublishReply;
    try {
      const slug = (JSON.parse(readFileSync(join(this.deps.stateDir, "builds", id, "files.json"), "utf8")) as { slug: string }).slug;
      const permit = mintPermit(publication.key, { job: id, digest: job.digest!, base: job.base!, slug, repo: publication.repo, owner: ownerId }, this.now);
      // A stopping service ends the wait. The client answers "cancelled", which is recorded as unknown (a branch last seen stays on record), and the next ask reads GitHub first.
      reply = await publication.client({ patch, permit }, AbortSignal.any([AbortSignal.timeout(PUBLISH_WAIT_MS + 5_000), ...(stop ? [stop] : [])]));
    } catch (err) {
      log(`publish ${id} failed: ${errorText(err)}`);
      reply = { ok: false, kind: "unknown", reason: "it could not be sent" };
    }
    if (reply.ok) {
      this.deps.queue.endPublish(id, "published", { url: reply.url }, this.now);
      return `${reply.created ? "Opened" : "Found"} the draft pull request for ${id}: ${reply.url} It is a draft; nothing is merged or deployed.`;
    }
    if (reply.kind === "branch") {
      const url = `https://github.com/${publication.repo}/tree/${reply.branch}`;
      this.deps.queue.endPublish(id, "branch", { url, reason: reply.reason }, this.now);
      return `A branch for ${id} is already public on GitHub, ${url}, but its draft pull request is not open: ${reply.reason}. Asking again reads GitHub first and opens the draft only if it is safe to.`;
    }
    const branchUrl = reply.kind === "unknown" && reply.branch ? `https://github.com/${publication.repo}/tree/${reply.branch}` : "";
    this.deps.queue.endPublish(id, reply.kind, { reason: reply.reason, ...(branchUrl ? { url: branchUrl } : {}) }, this.now);
    const known = this.deps.queue.publication(id)?.url;
    if (reply.kind === "refused") return known ? `Nothing more was published for ${id}: ${reply.reason}. Its branch ${known} was last seen public and the latest try could not confirm what is there now.` : `Nothing was published for ${id}: ${reply.reason}.`;
    const lastSeen = !branchUrl && known;
    return `The result of publishing ${id} is not known (${reply.reason}). ${branchUrl ? `Its branch is public, ${branchUrl}, and whether the draft pull request exists is not known.` : lastSeen ? `A branch was last seen public, ${lastSeen}, and this try could not confirm it.` : "A branch may already be public."} Asking again reads GitHub first and never opens a second draft.`;
  }

  async tell(job: Job, text: string): Promise<void> {
    await this.deps.chat.sendMessage(job.chatId, text, plain).catch((err) => log(`build message failed: ${errorText(err)}`));
  }

  // Runs until the signal: one job at a time, as the daily start limit allows.
  async drain(signal: AbortSignal): Promise<void> {
    let recovered = false;
    while (!signal.aborted) {
      try {
        // Until a restart's leftovers are dealt with, nothing is claimed: a stuck
        // running row would answer every claim with busy. A failure is tried again.
        if (!recovered) {
          // A call or guest of a job cut off by a restart is still held by the
          // guard its dispatch saved.
          for (const job of this.deps.queue.interrupted(this.now)) {
            await this.tell(job, `${job.id} was interrupted by a restart. Its result is unknown, so it was not run again.`);
          }
          recovered = true;
        }
        if (this.deps.hold?.active(this.now)) {
          await delay(5_000, undefined, { signal }).catch(() => {});
          continue;
        }
        const claimed = this.deps.queue.claim(this.now, this.deps.pilot?.id);
        if (claimed.kind === "job") await this.run(claimed.job, signal);
        else await delay(5_000, undefined, { signal }).catch(() => {});
      } catch (err) {
        log(`build loop failed: ${errorText(err)}`);
        await delay(5_000, undefined, { signal }).catch(() => {});
      }
    }
  }

  // The job's end is written until it holds, without the call being made again:
  // a running row left behind would turn every later claim away. Only a stopping
  // service gives up, and its restart finds the row.
  private async record(id: string, state: "checked" | "failed" | "stopped", reason: string, kept: { digest: string; base: string } | undefined, outer?: AbortSignal): Promise<boolean> {
    for (let wait = this.deps.retryMs ?? 1_000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        return this.deps.queue.finish(id, state, reason, this.now, kept);
      } catch (err) {
        log(`build ${id} could not be recorded: ${errorText(err)}`);
        if (outer?.aborted) throw err;
        await delay(wait, undefined, outer ? { signal: outer } : undefined).catch(() => {});
      }
    }
  }

  async run(job: Job, outer?: AbortSignal): Promise<void> {
    const cancel = new AbortController();
    this.running.set(job.id, cancel);
    const wallMs = this.deps.wallMs ?? BUILD_LIMITS.wallMs;
    // One clock for the whole job: Claude calls and the offline check share it.
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(wallMs), ...(outer ? [outer] : [])]);
    const started = this.now;
    // A job cancelled by the owner stays cancelled, and they were told so; any
    // other end is written here, so the job never stays running.
    const end = async (state: "checked" | "failed" | "stopped", reason: string, kept?: { digest: string; base: string }): Promise<boolean> => {
      if (!(await this.record(job.id, state, reason, kept, outer))) return false;
      await this.tell(job, this.describe(this.deps.queue.get(job.id, job.ownerId)!));
      return true;
    };
    const interrupted = () => (outer?.aborted ? "the service was stopping" : "it ran out of time");
    try {
      const taken = this.slugs();
      const first = firstPrompt(job.ask, this.deps.skillsDir, taken);
      let prompt = first;
      for (;;) {
        if (signal.aborted) return void (await end("stopped", `${interrupted()}.`));
        if (!this.deps.queue.takeCall(job.id, this.callLimit)) {
          if (this.deps.queue.get(job.id, job.ownerId)?.state !== "running") return;
          return void (await end("failed", `it did not pass its check in ${this.callLimit} Claude calls.`));
        }
        const remaining = Math.max(1_000, wallMs - (this.now - started));
        const reply = await this.deps.launcher({ prompt, schema: EDITS_JSON_SCHEMA, timeoutMs: remaining }, signal);
        if (!reply.ok) {
          // Quota, paid use, sign-in and time are final: no second try and no other provider.
          if (reply.stop === "failed") return void (await end("failed", `Claude Code did not give a usable answer: ${reply.message}.`));
          if (reply.stop === "cancelled") return void (await end("stopped", `${interrupted()}.`));
          return void (await end("stopped", `${reply.message}. No other provider is tried.`));
        }
        const parsed = parseEdits(reply.output, new Set(taken));
        if (!parsed.ok) {
          prompt = repairPrompt(first, parsed.reason);
          continue;
        }
        const check = await this.slot.use(signal, () => this.deps.checker(parsed.edits, signal));
        if (!check || signal.aborted) continue;
        // A check that could not be made is nothing new files can fix: no call is spent on it.
        if (!check.ok) return void (await end("stopped", `the offline check could not be made: ${check.message}.`));
        if (check.base !== this.deps.base) return void (await end("stopped", "the offline check ran against a commit of main other than the one this release pins."));
        if (check.editsDigest !== editsDigest(parsed.edits)) return void (await end("stopped", "the offline check did not report the files it was given."));
        if (!check.passed) {
          prompt = repairPrompt(first, `the offline check failed:\n${cleanDiagnostics(check.diagnostics)}`);
          continue;
        }
        const digest = this.keep(job.id, parsed.edits, check.base, check.editsDigest);
        if (!(await end("checked", "checked offline.", { digest, base: check.base }))) rmSync(join(this.deps.stateDir, "builds", job.id), { recursive: true, force: true });
        return;
      }
    } catch (err) {
      log(`build ${job.id} failed: ${errorText(err)}`);
      await end("failed", "the build hit an internal error.");
    } finally {
      this.running.delete(job.id);
    }
  }

  // The checked patch, with the commit of main and the digest of the bytes it was
  // checked as, private to this account. Written aside and moved into place, so a
  // stop never leaves a folder that looks whole.
  private keep(id: string, edits: Edits, base: string, checkedDigest: string): string {
    const builds = join(this.deps.stateDir, "builds");
    const folder = join(builds, id);
    const partial = `${folder}.tmp`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    const patch = renderPatch(edits);
    const digest = patchDigest(patch);
    writeFileSync(join(partial, "patch.diff"), patch, { mode: 0o600 });
    writeFileSync(
      join(partial, "files.json"),
      JSON.stringify({ slug: edits.slug, paths: edits.files.map((f) => skillPath(edits.slug, f.path)), base, checkedDigest, patchDigest: digest }),
      { mode: 0o600 },
    );
    chmodSync(partial, 0o700);
    renameSync(partial, folder);
    return digest;
  }
}

// Removes what is past its keeping time, and any patch folder that no job owns
// or that was left half written by a stop. It needs no Claude call and no
// service, so it runs whether or not the build route is on.
export function expireBuilds(queue: BuildQueue, stateDir: string, now: number): void {
  const builds = join(stateDir, "builds");
  for (const id of queue.purge(now)) rmSync(join(builds, id), { recursive: true, force: true });
  const owned = queue.patches();
  let names: string[] = [];
  try {
    names = readdirSync(builds);
  } catch {
    return;
  }
  for (const name of names) if (!owned.has(name)) rmSync(join(builds, name), { recursive: true, force: true });
}
