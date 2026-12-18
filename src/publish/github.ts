import { createSign } from "node:crypto";
import { registerSecret } from "../log.js";

// The publisher's whole contact with GitHub. The App's key is used for one
// thing: asking for an installation token narrowed to this repository and to
// Contents and Pull requests write, which is checked when it arrives.

export type Fetch = typeof fetch;

export interface Reply {
  status: number;
  json: unknown;
}

// A write whose outcome is not known: the connection failed or the server did,
// so GitHub may or may not have acted. The caller reads before it acts again.
export class Ambiguous extends Error {}

export interface Api {
  get(path: string): Promise<Reply>;
  // Throws Ambiguous when the effect is unknown.
  write(method: "POST" | "PATCH", path: string, body: unknown): Promise<Reply>;
}

export interface AppSettings {
  apiUrl: string;
  appId: string;
  installationId: string;
  privateKey: string;
  repo: string;
}

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64url");

export function appJwt(appId: string, privateKey: string, nowMs: number): string {
  const issued = Math.floor(nowMs / 1000);
  const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64(JSON.stringify({ iat: issued - 60, exp: issued + 5 * 60, iss: appId }));
  const signature = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(privateKey);
  return `${head}.${claims}.${b64(signature)}`;
}

const HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "tuber-publisher" };

async function call(doFetch: Fetch, url: string, method: string, token: string, body?: unknown): Promise<Reply> {
  const response = await doFetch(url, {
    method,
    headers: { ...HEADERS, authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

// Throws, with nothing used, unless the token is exactly as narrow as asked.
export type Access = "read" | "write";

export async function installationToken(settings: AppSettings, now: number, doFetch: Fetch = fetch, access: Access = "write"): Promise<string> {
  const [owner, name] = settings.repo.split("/");
  const jwt = appJwt(settings.appId, settings.privateKey, now);
  registerSecret(jwt);
  const minted = await call(doFetch, `${settings.apiUrl}/app/installations/${encodeURIComponent(settings.installationId)}/access_tokens`, "POST", jwt, {
    repositories: [name],
    permissions: { contents: access, pull_requests: access },
  });
  const body = record(minted.json);
  if (minted.status !== 201 || typeof body.token !== "string") throw new Error(`GitHub did not give an installation token (${minted.status})`);
  const token = body.token;
  registerSecret(token);
  const permissions = record(body.permissions);
  const granted = Object.entries(permissions).filter(([key]) => key !== "metadata");
  const exact = granted.length === 2 && permissions.contents === access && permissions.pull_requests === access;
  const repositories = Array.isArray(body.repositories) ? body.repositories.map((r) => record(r).full_name) : [];
  if (!exact || body.repository_selection !== "selected" || repositories.length !== 1 || repositories[0] !== `${owner}/${name}`) {
    // The token is left to expire; it is never used.
    throw new Error(`the installation token is broader or other than Contents and Pull requests (${access}) on the one repository`);
  }
  return token;
}

export async function installationApi(settings: AppSettings, now: number, doFetch: Fetch = fetch, access: Access = "write"): Promise<Api> {
  const token = await installationToken(settings, now, doFetch, access);
  return {
    get: (path) => call(doFetch, `${settings.apiUrl}${path}`, "GET", token),
    write: async (method, path, payload) => {
      let reply: Reply;
      try {
        reply = await call(doFetch, `${settings.apiUrl}${path}`, method, token, payload);
      } catch {
        throw new Ambiguous("the connection ended before GitHub answered");
      }
      if (reply.status >= 500 || reply.status === 408 || reply.status === 429) throw new Ambiguous(`GitHub answered ${reply.status}`);
      return reply;
    },
  };
}
