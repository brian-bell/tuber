import { parseLink } from "../links.js";

export const FIXES = ["browser", "discourse", "hn", "x", "youtube", "retry"] as const;
export type Fix = (typeof FIXES)[number];

// What reading-lite recorded about a failed reading.
export interface Failure {
  url: string;
  code: string;
  message: string;
  // Which step of reading-lite's processing failed.
  stage: string | undefined;
  httpStatus: number | undefined;
  retryable: boolean;
}

export type Pick =
  | { fix: Fix }
  // No fix is safe or possible; said to the owner as it stands.
  | { refuse: string }
  | { unknown: true };

export function hnItemId(url: URL): string | null {
  if (url.hostname !== "news.ycombinator.com" || url.pathname !== "/item") return null;
  const id = url.searchParams.get("id");
  return id && /^\d+$/.test(id) ? id : null;
}

// A topic's address is /t/<slug>/<id> or /t/<id>, either with a post number, under
// whatever path the forum is installed at.
export function discourseTopic(url: URL): { base: string; id: string } | null {
  const match = /^(.*?)\/t\/(?:[^/]*[^/\d][^/]*\/)?(\d+)(?:\/\d+)?\/?$/.exec(url.pathname);
  return match ? { base: `${url.origin}${match[1]}`, id: match[2]! } : null;
}

// The reasons that mean the page reached reading-lite but not as readable text.
const UNREADABLE = new Set(["SourceRejectedError", "OpenAISourceRejectedError", "GeminiSourceRejectedError"]);
// reading-lite's own provider account or key trouble: the page is fine, and only the
// owner can fix the account, so no fetch here would help. reading-lite records the
// code of ProviderAccountError and TenantProviderKeyError as their name, not their
// class name; SummarizerConfigError is recorded by its class name.
const ACCOUNT_ERRORS = new Set([
  "provider_key_invalid",
  "provider_model_access",
  "provider_insufficient_quota",
  "hosted_provider_quota",
  "provider_key_required",
  "provider_key_undecryptable",
  "SummarizerConfigError",
]);
const FETCH_ERRORS = new Set(["FetchTimeoutError", "TooManyRedirectsError", "DestinationResolutionError"]);

export function pickFix(failure: Failure): Pick {
  const { code, httpStatus } = failure;
  // reading-lite would not fetch it, so this machine, on the owner's own network,
  // must not either.
  if (code === "BlockedHostError") return { refuse: "reading-lite blocked that address as unsafe to fetch" };

  if (ACCOUNT_ERRORS.has(code)) {
    return { refuse: `reading-lite's own model account or key needs attention (${code}), which fetching the page again cannot fix` };
  }
  if (code === "RedditManualImportError") {
    return { refuse: "reading-lite cannot fetch Reddit threads; they are imported with its reddit-import skill" };
  }

  let url: URL;
  try {
    url = new URL(failure.url);
  } catch {
    return { refuse: "its address is not a web link" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { refuse: "its address is not a web link" };

  if (hnItemId(url)) return { fix: "hn" };
  const source = parseLink(failure.url)?.key.split(":")[0];
  if (source === "x" || source === "youtube") return { fix: source };

  // reading-lite records a status for its own providers' refusals too; only the
  // fetch's status says anything about the site.
  const fetchStage = failure.stage === "fetch_source";
  if (fetchStage && (httpStatus === 401 || httpStatus === 402)) {
    return { refuse: `the site asks for a login or payment (HTTP ${httpStatus}), which I do not get around` };
  }
  if (fetchStage && (httpStatus === 404 || httpStatus === 410)) return { refuse: `the page is gone (HTTP ${httpStatus})` };

  // A reading that sat pending past reading-lite's limit: processing never finished.
  if (code === "stale_pending") return { fix: "retry" };

  const fetchFailed = fetchStage && (code === "BadStatusError" || FETCH_ERRORS.has(code));
  if (fetchFailed || UNREADABLE.has(code)) return { fix: discourseTopic(url) ? "discourse" : "browser" };

  // The page was fine and something of reading-lite's own was not.
  if (failure.retryable) return { fix: "retry" };
  return { unknown: true };
}
