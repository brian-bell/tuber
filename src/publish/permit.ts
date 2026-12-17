import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

// The owner's confirmation, as the bot records it and the publisher checks for
// itself. The publisher acts on a permit only if its own check passes, so a
// request that merely arrives on the socket authorizes nothing.

export const PERMIT_TTL_MS = 10 * 60_000;

export const PERMIT = z.strictObject({
  v: z.literal(1),
  job: z.string().regex(/^bj_[0-9a-f]{12}$/),
  // sha256 of the patch the owner confirmed, and the commit of main it was checked on.
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  base: z.string().regex(/^[0-9a-f]{40}$/),
  slug: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  owner: z.number().int(),
  issued: z.number().int(),
  expires: z.number().int(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
});
export type Permit = z.infer<typeof PERMIT>;

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const mac = (key: string, body: string) => createHmac("sha256", key).update(`tuber-permit.${body}`).digest();

export function mintPermit(key: string, fields: Omit<Permit, "v" | "issued" | "expires" | "nonce">, now: number): string {
  const permit: Permit = { v: 1, ...fields, issued: now, expires: now + PERMIT_TTL_MS, nonce: randomBytes(16).toString("hex") };
  const body = b64(JSON.stringify(permit));
  return `${body}.${b64(mac(key, body))}`;
}

export type Checked = { ok: true; permit: Permit } | { ok: false; reason: string };

export function checkPermit(key: string, token: string, expected: { digest: string; repo: string }, now: number): Checked {
  if (key.length < 32) return { ok: false, reason: "no permit key is set" };
  const [body, tag, ...rest] = token.split(".");
  if (!body || !tag || rest.length > 0) return { ok: false, reason: "the permit is malformed" };
  const given = Buffer.from(tag, "base64url");
  const want = mac(key, body);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return { ok: false, reason: "the permit is not signed by Tuber" };
  let parsed;
  try {
    parsed = PERMIT.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  } catch {
    return { ok: false, reason: "the permit is malformed" };
  }
  if (!parsed.success) return { ok: false, reason: "the permit is malformed" };
  const permit = parsed.data;
  if (now >= permit.expires || now < permit.issued - 60_000) return { ok: false, reason: "the permit has expired" };
  if (permit.expires - permit.issued !== PERMIT_TTL_MS) return { ok: false, reason: "the permit's lifetime is not the allowed one" };
  if (permit.digest !== expected.digest) return { ok: false, reason: "the permit is for a different patch" };
  if (permit.repo !== expected.repo) return { ok: false, reason: "the permit is for a different repository" };
  return { ok: true, permit };
}
