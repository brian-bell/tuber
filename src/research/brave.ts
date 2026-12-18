// The one search provider: Brave's web search, called with a public query and the key
// that setup holds. A refusal, a limit or an outage is reported as it is: no other
// provider is tried and nothing is retried.
import { USER_AGENT } from "../sources/web.js";

export interface SearchResult {
  title: string;
  url: string;
  // When the provider says the page was published, as it says it.
  age?: string;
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
      res = await send(url, { headers: { accept: "application/json", "x-subscription-token": key, "user-agent": USER_AGENT }, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new SearchError("the search provider did not answer");
    }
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
      if (typeof row?.url !== "string" || typeof row.title !== "string") return [];
      return [{ title: row.title.replace(/\s+/g, " ").trim().slice(0, 200), url: row.url, ...(typeof row.age === "string" ? { age: row.age.slice(0, 40) } : {}) }];
    });
  };
}
