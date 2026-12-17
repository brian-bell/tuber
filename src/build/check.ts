import { createHash } from "node:crypto";
import { z } from "zod";
import { redact } from "../log.js";
import { BUILD_LIMITS } from "./limits.js";
import type { Edits } from "./edits.js";

// What the offline check is given and what it answers. The files are sent as
// one fixed byte string, and the answer names the digest of the bytes the guest
// read and the commit of main its image was made from, so the stored patch can be
// tied to what was actually checked.

export const editsBytes = (edits: Edits): string => JSON.stringify(edits);
export const editsDigest = (edits: Edits): string => createHash("sha256").update(editsBytes(edits)).digest("hex");

const BASE = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;

// What a guest prints, and the check service passes on.
export const GUEST_ANSWER = z.strictObject({
  passed: z.boolean(),
  diagnostics: z.string().max(100_000),
  base: z.string().regex(BASE),
  editsDigest: z.string().regex(DIGEST),
});

export const CHECK_REPLY = z.union([
  z.strictObject({ ok: z.literal(true), passed: z.boolean(), diagnostics: z.string().max(100_000), base: z.string().regex(BASE), editsDigest: z.string().regex(DIGEST) }),
  // The check could not be made: the guest, its image or its time failed, which
  // is nothing the skill's files can be blamed for.
  z.strictObject({ ok: z.literal(false), message: z.string().max(300) }),
]);
export type CheckReply = z.infer<typeof CHECK_REPLY>;

export type Checker = (edits: Edits, signal: AbortSignal) => Promise<CheckReply>;

// Text from a check that ran generated code. It may hold anything, so it is
// reduced to printable text, stripped of the owner's registered secrets and of
// anything shaped like a credential, and cut short.
export function cleanDiagnostics(text: string): string {
  return redact(text)
    .replace(/[^\n\t\x20-\x7e]/g, "?")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[long token removed]")
    .replace(/(sk-ant-|ghp_|github_pat_|xox[abprs]-)\S*/g, "[credential removed]")
    .slice(0, BUILD_LIMITS.diagnosticChars);
}
