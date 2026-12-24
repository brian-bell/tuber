// The owner's one Google sign-in, shared by every command that calls a Google
// API. Setup asks for it once and keeps the refresh token with the other secrets.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Config } from "./config.js";
import { registerSecret } from "./log.js";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
// Removing a video from a playlist needs more than the read-only scope.
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
// The morning digest reads the owner's calendars and changes none: events and the calendar list, both read-only.
export const CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
export const CALENDAR_LIST_SCOPE = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
export const GOOGLE_SCOPES = [GMAIL_SCOPE, YOUTUBE_SCOPE, CALENDAR_EVENTS_SCOPE, CALENDAR_LIST_SCOPE];

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export interface GoogleCredentials extends GoogleClient {
  refreshToken: string;
}

export class GoogleError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GoogleError";
  }
}

async function tokenRequest(form: Record<string, string>, send: typeof fetch): Promise<Record<string, unknown>> {
  const res = await send(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const body = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!res.ok) {
    // invalid_grant: the sign-in was revoked or has lapsed, and only the owner can renew it.
    if (body.error === "invalid_grant") {
      throw new GoogleError(res.status, "the Google sign-in no longer works; run the setup script again to sign in");
    }
    throw new GoogleError(res.status, `Google sign-in failed: ${String(body.error ?? `HTTP ${res.status}`)}`);
  }
  return body;
}

export class GoogleAuth {
  private cached: { token: string; expires: number; scopes: string[] } | undefined;

  constructor(
    private readonly credentials: GoogleCredentials,
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.cached && this.now() < this.cached.expires) return this.cached.token;
    const body = await tokenRequest(
      {
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
        refresh_token: this.credentials.refreshToken,
        grant_type: "refresh_token",
      },
      this.send,
    );
    if (typeof body.access_token !== "string") throw new GoogleError(0, "Google sent no access token");
    registerSecret(body.access_token);
    // Renewed a minute early, so a token does not lapse on its way to Google.
    this.cached = { token: body.access_token, expires: this.now() + (Number(body.expires_in ?? 0) - 60) * 1000, scopes: String(body.scope ?? "").split(" ").filter(Boolean) };
    return body.access_token;
  }

  // The permissions the sign-in holds, as Google reports them with a fresh access token.
  async grantedScopes(): Promise<string[]> {
    await this.accessToken();
    return this.cached?.scopes ?? [];
  }

  // A JSON call to a Google API as the signed-in owner.
  async call<T>(url: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await this.send(url, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(60_000),
    });
    // YouTube answers a removal with 204 and no body.
    if (res.status === 204) return {} as T;
    const body = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
    if (!res.ok || body === null) {
      throw new GoogleError(res.status, `Google answered HTTP ${res.status}: ${body?.error?.message ?? "no message"}`);
    }
    return body;
  }
}

export function googleAuth(config: Config, send: typeof fetch = fetch): GoogleAuth | undefined {
  const { clientId, clientSecret, refreshToken } = config.google;
  return clientId && clientSecret && refreshToken ? new GoogleAuth({ clientId, clientSecret, refreshToken }, send) : undefined;
}

export interface SignInIo {
  // Where the owner may paste the address their browser ended on.
  input: Readable;
  // Where the instructions go. Never the token.
  prompt: Writable;
  send?: typeof fetch;
}

// Google's loopback flow with PKCE. A browser on this machine reaches the
// listener. A browser elsewhere fails to load the last page, and its address,
// pasted here, carries the same code.
export async function signIn(client: GoogleClient, io: SignInIo): Promise<string> {
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  let answer!: (code: string) => void;
  let refuse!: (err: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    answer = resolve;
    refuse = reject;
  });
  const take = (address: URL): boolean => {
    if (address.searchParams.get("state") !== state) return false;
    const got = address.searchParams.get("code");
    if (got) answer(got);
    else refuse(new GoogleError(0, `Google did not sign you in: ${address.searchParams.get("error") ?? "no code"}`));
    return true;
  };

  const server = createServer((req, res) => {
    const taken = take(new URL(req.url ?? "/", "http://127.0.0.1"));
    res.writeHead(taken ? 200 : 404, { "content-type": "text/plain; charset=utf-8" });
    res.end(taken ? "Tuber has your answer. You can close this page." : "Nothing here.");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const lines = createInterface({ input: io.input, terminal: false });
  lines.on("line", (line) => {
    // Setup waits on this step, so it has to be possible to leave it.
    if (line.trim() === "s") return refuse(new GoogleError(0, "skipped"));
    try {
      if (!take(new URL(line.trim()))) io.prompt.write("That address is not from this sign-in.\n");
    } catch {
      io.prompt.write("Paste the whole address, starting with http://127.0.0.1\n");
    }
  });

  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirect,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    // Without it Google sends no refresh token on a second sign-in.
    prompt: "consent",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  io.prompt.write(
    `Open this address and sign in to the Google account whose mail Tuber reads:\n\n${url}\n\n` +
      "If the last page does not load, copy its whole address and paste it here. s skips.\n",
  );

  try {
    const body = await tokenRequest(
      {
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code: await code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirect,
      },
      io.send ?? fetch,
    );
    // Google lets the owner untick a permission on its consent page.
    const granted = String(body.scope ?? "").split(" ");
    if (!GOOGLE_SCOPES.every((scope) => granted.includes(scope))) {
      throw new GoogleError(0, "not every permission was allowed; sign in again and allow all of them");
    }
    if (typeof body.refresh_token !== "string") throw new GoogleError(0, "Google sent no refresh token");
    return body.refresh_token;
  } finally {
    lines.close();
    server.close();
    server.closeAllConnections();
  }
}
