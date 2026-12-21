import { registerSecret } from "./log.js";
import { PLAYLIST_TITLE } from "./videos.js";

export const DEFAULT_MODEL = "anthropic/claude-opus-5.5";
export const DEFAULT_GATEWAY = "tuber";
export const DEFAULT_READINGLITE_URL = "https://readinglite.ai";
export const DEFAULT_TELEGRAM_URL = "https://api.telegram.org";
// Few public instances still answer their API; this one did in December 2026.
export const DEFAULT_INVIDIOUS_URLS = "https://yt.chocolatemoo53.com";

export interface Config {
  readingLiteUrl: string;
  readingLiteToken: string | undefined;
  // YYYY-MM-DD. reading-lite has no call that tells a bearer token its own
  // expiry, so it is written down when the token is minted.
  readingLiteTokenExpires: string | undefined;
  telegramToken: string | undefined;
  telegramOwnerId: number | undefined;
  telegramUrl: string;
  defaultModel: string;
  // The one way to a model: a Cloudflare AI Gateway, by account, gateway name and a token scoped to it.
  cloudflare: { accountId: string | undefined; gatewayId: string; token: string | undefined };
  // The owner's Google sign-in: see google.ts.
  google: { clientId: string | undefined; clientSecret: string | undefined; refreshToken: string | undefined };
  stateDir: string;
  // Where each sweep run leaves its record, for the status reader.
  statusDir: string;
  // Where setup puts yt-dlp and Deno.
  toolsDir: string;
  invidiousUrls: string[];
  // The playlist of the owner's own that the noon sweep reads.
  youtubePlaylist: string;
  // Where the service that opens web pages listens.
  browserSocket: string;
  // The browser service that opens only public https pages, for lookups.
  browserPublicSocket: string;
  skillSocket: string;
  // 30-day answers: on unless TUBER_LAST30DAYS=off, and never in a paid trial. They also need the engine's unit, which setup installs.
  last30: boolean;
  // Where the 30-day engine's own unit listens.
  last30Socket: string;
  // The build route: off unless TUBER_BUILD=on. The launcher holds the Claude
  // sign-in and the check runs the generated files; neither is Tuber.
  build: boolean;
  // As written, for the route's own setup to judge.
  buildSetting: string | undefined;
  // The commit of main the offline check's image was made from; required with the route.
  buildBase: string | undefined;
  // The ticket of a rollout's one-build pilot, which TUBER_BUILD=pilot needs: see build/pilot.ts.
  buildPilot: string | undefined;
  claudeSocket: string;
  buildCheckSocket: string;
  // Publication of a checked build as a draft pull request: off unless
  // TUBER_PUBLISH=confirm-diff, and only with the route on.
  publishSetting: string | undefined;
  publishSocket: string;
  // The repository the publisher may write to, and the key its permits are signed with.
  publishRepo: string;
  publishPermitKey: string | undefined;
  // A paid trial run's spending limit is on: see trial.ts.
  trial: boolean;
  // Where the chat's recent turns are kept: on Tuber's disk, so a restart keeps
  // them, or in memory only.
  chatMemory: "disk" | "ram";
  // Answers to current questions from public sources: on only with TUBER_SEARCH=on and a Brave key,
  // never in a paid trial. See research/.
  search: boolean;
  braveKey: string | undefined;
  // What a lookup lets a model read: short public excerpts for tool-free reader calls (excerpts), or
  // nothing but code's own list of checked links (metadata).
  searchEvidence: "excerpts" | "metadata";
}

// A bearer token must not cross the network unencrypted.
export function isSecureUrl(raw: string): boolean {
  const url = new URL(raw);
  return url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function secureUrl(name: string, raw: string): string {
  if (!isSecureUrl(raw)) throw new Error(`${name} must be https`);
  return raw.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const read = (name: string) => env[name]?.trim() || undefined;
  const expires = read("TUBER_READINGLITE_TOKEN_EXPIRES");
  if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) {
    throw new Error("TUBER_READINGLITE_TOKEN_EXPIRES must be YYYY-MM-DD");
  }
  const owner = read("TUBER_TELEGRAM_OWNER_ID");
  if (owner && !/^\d+$/.test(owner)) throw new Error("TUBER_TELEGRAM_OWNER_ID must be a number");

  const account = read("CLOUDFLARE_ACCOUNT_ID");
  const gateway = read("TUBER_CLOUDFLARE_GATEWAY");
  // Both go into the request's address, so a malformed value is refused rather than sent.
  if (account && !/^[a-f0-9]{32}$/i.test(account)) throw new Error("CLOUDFLARE_ACCOUNT_ID must be the 32 hexadecimal characters of the account ID");
  if (gateway && !/^[a-z0-9][a-z0-9_-]*$/i.test(gateway)) throw new Error("TUBER_CLOUDFLARE_GATEWAY must be a gateway name");

  const trial = read("TUBER_TRIAL");
  // Refused rather than read as off: a mistyped value must not spend freely.
  if (trial && trial !== "on") throw new Error("TUBER_TRIAL must be on, or not set");

  const memory = read("TUBER_CHAT_MEMORY") ?? "disk";
  // Refused rather than guessed: a mistyped value must not decide what is kept on disk.
  if (memory !== "disk" && memory !== "ram") throw new Error("TUBER_CHAT_MEMORY must be disk or ram, or not set");

  const search = read("TUBER_SEARCH");
  // Refused rather than read as off, like the trial: a mistyped value must not leave a lookup half set up.
  if (search && search !== "on") throw new Error("TUBER_SEARCH must be on, or not set");
  const evidence = read("TUBER_SEARCH_EVIDENCE") ?? "excerpts";
  // Refused rather than guessed: it decides whether a model reads fetched text.
  if (evidence !== "excerpts" && evidence !== "metadata") throw new Error("TUBER_SEARCH_EVIDENCE must be excerpts or metadata, or not set");

  const last30 = read("TUBER_LAST30DAYS");
  // Refused rather than read as on: a mistyped value must not leave a question running that the owner meant to turn off.
  if (last30 && last30 !== "on" && last30 !== "off") throw new Error("TUBER_LAST30DAYS must be on or off, or not set");

  const build = read("TUBER_BUILD");
  // Judged where the route is set up, not here: a mistyped build setting must
  // leave the route off, never stop Telegram, imports and sweeps.
  const buildBase = read("TUBER_BUILD_BASE");

  const config: Config = {
    readingLiteUrl: secureUrl("TUBER_READINGLITE_URL", read("TUBER_READINGLITE_URL") ?? DEFAULT_READINGLITE_URL),
    readingLiteToken: read("TUBER_READINGLITE_TOKEN"),
    readingLiteTokenExpires: expires,
    telegramToken: read("TUBER_TELEGRAM_TOKEN"),
    telegramOwnerId: owner ? Number(owner) : undefined,
    telegramUrl: secureUrl("TUBER_TELEGRAM_URL", read("TUBER_TELEGRAM_URL") ?? DEFAULT_TELEGRAM_URL),
    defaultModel: read("TUBER_MODEL") ?? DEFAULT_MODEL,
    cloudflare: {
      accountId: account,
      gatewayId: gateway ?? DEFAULT_GATEWAY,
      token: read("TUBER_CLOUDFLARE_AI_TOKEN"),
    },
    google: {
      clientId: read("TUBER_GOOGLE_CLIENT_ID"),
      clientSecret: read("TUBER_GOOGLE_CLIENT_SECRET"),
      refreshToken: read("TUBER_GOOGLE_REFRESH_TOKEN"),
    },
    stateDir: read("TUBER_STATE_DIR") ?? "/var/lib/tuber",
    statusDir: read("TUBER_STATUS_DIR") ?? "/var/lib/tuber-status",
    trial: trial === "on",
    chatMemory: memory,
    search: search === "on" && read("TUBER_BRAVE_API_KEY") !== undefined && trial !== "on",
    braveKey: read("TUBER_BRAVE_API_KEY"),
    searchEvidence: evidence,
    toolsDir: read("TUBER_TOOLS_DIR") ?? "/opt/tuber/tools",
    invidiousUrls: (read("TUBER_INVIDIOUS_URLS") ?? DEFAULT_INVIDIOUS_URLS)
      .split(/[\s,]+/)
      .map((url) => secureUrl("TUBER_INVIDIOUS_URLS", url)),
    youtubePlaylist: read("TUBER_YOUTUBE_PLAYLIST") ?? PLAYLIST_TITLE,
    browserSocket: read("TUBER_BROWSER_SOCKET") ?? "/run/tuber-browser.sock",
    browserPublicSocket: "/run/tuber-browser-public.sock",
    skillSocket: read("TUBER_SKILL_SOCKET") ?? "/run/tuber-skill.sock",
    last30: last30 !== "off",
    last30Socket: read("TUBER_LAST30_SOCKET") ?? "/run/tuber-last30.sock",
    build: build === "on",
    buildSetting: build,
    buildBase,
    buildPilot: read("TUBER_BUILD_PILOT"),
    claudeSocket: read("TUBER_CLAUDE_SOCKET") ?? "/run/tuber-claude.sock",
    buildCheckSocket: read("TUBER_BUILD_CHECK_SOCKET") ?? "/run/tuber-build-check.sock",
    publishSetting: read("TUBER_PUBLISH"),
    publishSocket: read("TUBER_PUBLISH_SOCKET") ?? "/run/tuber-publish.sock",
    publishRepo: read("TUBER_PUBLISH_REPO") ?? "brian-bell/tuber",
    publishPermitKey: read("TUBER_PUBLISH_PERMIT_KEY"),
  };
  const { clientSecret, refreshToken } = config.google;
  for (const value of [config.readingLiteToken, config.telegramToken, config.publishPermitKey, config.braveKey, config.cloudflare.token, clientSecret, refreshToken]) {
    registerSecret(value);
  }
  return config;
}
