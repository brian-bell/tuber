import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorText, log } from "../log.js";
import type { Chat } from "../telegram.js";
import { EDITS_JSON_SCHEMA, parseEdits, patchDigest, renderPatch, skillPath, type Edits } from "./edits.js";
import type { Checker, Launcher } from "./clients.js";
import { BUILD_LIMITS } from "./limits.js";
import { firstPrompt, repairPrompt } from "./prompt.js";
import type { BuildQueue, Job } from "./queue.js";

export interface BuildDeps {
  queue: BuildQueue;
  launcher: Launcher;
  checker: Checker;
  chat: Chat;
  // Private patches are written here, one folder for each job.
  stateDir: string;
  // The release's own skills: examples to show Claude and slugs a build must not reuse.
  skillsDir: string;
  now?: () => number;
}

const plain = { plain: true } as const;

// What the owner asks of the build route, and the loop that runs one job at a
// time. Nothing here publishes: the end of a job is a checked patch kept
// privately on this machine.
export class BuildService {
  private readonly running = new Map<string, AbortController>();

  constructor(private readonly deps: BuildDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private slugs(): string[] {
    try {
      return readdirSync(this.deps.skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  }

  submit(input: { source: string; ownerId: number; chatId: number; ask: string }): string {
    // Saved before the owner is told: a restart must find the job.
    const queued = this.deps.queue.enqueue(input, this.now);
    if (queued.kind === "full") return `${BUILD_LIMITS.waiting} builds are already waiting. Cancel one with /build cancel <id>, or wait for one to finish.`;
    const { job } = queued;
    // A redelivered message whose job has ended is answered with how it ended.
    if (queued.kind === "existing" && job.state !== "queued" && job.state !== "running") return `That message was already handled. ${this.describe(job)}`;
    const same = queued.kind === "existing" ? "That request is already queued as " : "Queued as ";
    return `${same}${job.id}. Claude Code will write a skill and it will be checked offline; nothing is published. /build status ${job.id} shows how it is going, /build cancel ${job.id} stops it.`;
  }

  status(id: string, ownerId: number): string {
    const job = this.deps.queue.get(id, ownerId);
    if (!job) return `I have no build ${id}.`;
    return this.describe(job);
  }

  private describe(job: Job): string {
    const calls = `${job.calls} of ${BUILD_LIMITS.calls} Claude calls used`;
    switch (job.state) {
      case "queued": {
        const at = this.deps.queue.nextStart(this.now);
        return at > this.now
          ? `${job.id} is waiting: two builds have already started in the last day. It can start in about ${Math.ceil((at - this.now) / 3_600_000)} hours.`
          : `${job.id} is waiting for its turn.`;
      }
      case "running":
        return `${job.id} is running; ${calls}.`;
      case "checked":
        return `${job.id} is done: a checked patch is kept on this machine (sha256 ${job.digest?.slice(0, 16)}). Nothing is published. ${calls}.`;
      case "cancelled":
        return `${job.id} was cancelled; ${calls}.`;
      case "failed":
      case "stopped":
        return `${job.id} ${job.state === "stopped" ? "was stopped" : "failed"}: ${job.reason} ${calls}.`;
    }
  }

  cancel(id: string, ownerId: number): string {
    const result = this.deps.queue.cancel(id, ownerId, this.now);
    if (result.kind === "unknown") return `I have no build ${id}.`;
    if (result.kind === "finished") return `${id} had already ended. ${this.describe(result.job)}`;
    if (result.wasRunning) this.running.get(id)?.abort();
    return `${id} is cancelled.`;
  }

  // The owner's own patch, for them to read on this machine.
  patchPath(id: string): string {
    return join(this.deps.stateDir, "builds", id, "patch.diff");
  }

  async tell(job: Job, text: string): Promise<void> {
    await this.deps.chat.sendMessage(job.chatId, text, plain).catch((err) => log(`build message failed: ${errorText(err)}`));
  }

  // Runs until the signal: one job at a time, as the daily start limit allows.
  async drain(signal: AbortSignal): Promise<void> {
    for (const job of this.deps.queue.interrupted(this.now)) {
      await this.tell(job, `${job.id} was interrupted by a restart. Its result is unknown, so it was not run again.`);
    }
    while (!signal.aborted) {
      try {
        this.expire();
        const claimed = this.deps.queue.claim(this.now);
        if (claimed.kind === "job") await this.run(claimed.job, signal);
        else await delay(5_000, undefined, { signal }).catch(() => {});
      } catch (err) {
        log(`build loop failed: ${errorText(err)}`);
        await delay(5_000, undefined, { signal }).catch(() => {});
      }
    }
  }

  private expire(): void {
    for (const id of this.deps.queue.expired(this.now)) rmSync(join(this.deps.stateDir, "builds", id), { recursive: true, force: true });
  }

  async run(job: Job, outer?: AbortSignal): Promise<void> {
    const cancel = new AbortController();
    this.running.set(job.id, cancel);
    // One clock for the whole job: Claude calls and the offline check share it.
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(BUILD_LIMITS.wallMs), ...(outer ? [outer] : [])]);
    const started = this.now;
    const end = async (state: "checked" | "failed" | "stopped", reason: string, digest?: string) => {
      // A job cancelled meanwhile stays cancelled, and the owner was told so.
      if (this.deps.queue.finish(job.id, state, reason, this.now, digest)) await this.tell(job, this.describe(this.deps.queue.get(job.id, job.ownerId)!));
    };
    try {
      const taken = this.slugs();
      const first = firstPrompt(job.ask, this.deps.skillsDir, taken);
      let prompt = first;
      for (;;) {
        if (signal.aborted) return await end("stopped", outer?.aborted ? "the service was stopping" : "it ran out of time or was cancelled");
        if (!this.deps.queue.takeCall(job.id)) {
          const now = this.deps.queue.get(job.id, job.ownerId);
          if (now?.state !== "running") return;
          return await end("failed", `it did not pass its check in ${BUILD_LIMITS.calls} Claude calls.`);
        }
        const remaining = Math.max(1_000, BUILD_LIMITS.wallMs - (this.now - started));
        const reply = await this.deps.launcher({ prompt, schema: EDITS_JSON_SCHEMA, timeoutMs: remaining }, signal);
        if (!reply.ok) {
          // Quota, paid use, sign-in and time are final: no second try and no other provider.
          if (reply.stop === "failed") return await end("failed", `Claude Code did not give a usable answer: ${reply.message}.`);
          if (reply.stop === "cancelled") return;
          return await end("stopped", `${reply.message}. No other provider is tried.`);
        }
        const parsed = parseEdits(reply.output, new Set(taken));
        if (!parsed.ok) {
          prompt = repairPrompt(first, parsed.reason);
          continue;
        }
        const check = await this.deps.checker(parsed.edits, signal);
        if (signal.aborted) continue;
        if (!check.passed) {
          prompt = repairPrompt(first, `the offline check failed:\n${check.diagnostics}`);
          continue;
        }
        const digest = this.keep(job.id, parsed.edits);
        return await end("checked", "checked offline.", digest);
      }
    } catch (err) {
      log(`build ${job.id} failed: ${errorText(err)}`);
      await end("failed", "the build hit an internal error.");
    } finally {
      this.running.delete(job.id);
    }
  }

  // The checked patch and the files it was made from, private to this account.
  private keep(id: string, edits: Edits): string {
    const folder = join(this.deps.stateDir, "builds", id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const patch = renderPatch(edits);
    writeFileSync(join(folder, "patch.diff"), patch, { mode: 0o600 });
    writeFileSync(join(folder, "files.json"), JSON.stringify({ slug: edits.slug, paths: edits.files.map((f) => skillPath(edits.slug, f.path)) }), { mode: 0o600 });
    chmodSync(folder, 0o700);
    return patchDigest(patch);
  }
}
