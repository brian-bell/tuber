// The one search provider: Brave's web search, called with a public query and the key
// that setup holds. A refusal, a limit or an outage is reported as it is: no other
// provider is tried and nothing is retried.
import { USER_AGENT } from "../sources/web.js";

export interface SearchResult {
  url: string;
}

export type Search = (query: string, signal: AbortSignal) => Promise<SearchResult[]>;

export class SearchError extends Error {}

const ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
export const RESULTS_ASKED = 8;

export function braveSearch(key: string, send: typeof fetch = fetch): Search {
  return async (query, signal) => {
    const url = `${ENDPOINT}?${new URLSearchParams({ q: query, count: String(RESULTS_ASKED), safesearch: "moderate", text_decorations: "false" })}`;
    let res: Response;
    try {
      res = await send(url, { headers: { accept: "application/json", "x-subscription-token": key, "user-agent": USER_AGENT }, signal, redirect: "manual" });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new SearchError("the search provider did not answer");
    }
    // The key travels in a header that fetch would send on to another origin; a redirect from this fixed address is a failure.
    if (res.status >= 300 && res.status < 400) throw new SearchError("the search provider answered with a redirect");
    if (res.status === 401 || res.status === 403) throw new SearchError("the search provider refused the key");
    if (res.status === 429) throw new SearchError("the search provider says its limit is used up");
    if (!res.ok) throw new SearchError(`the search provider answered HTTP ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new SearchError("the search provider sent no readable answer");
    }
    const rows = (body as { web?: { results?: unknown } })?.web?.results;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row: Record<string, unknown>) => {
      return typeof row?.url === "string" ? [{ url: row.url }] : [];
    });
  };
}
