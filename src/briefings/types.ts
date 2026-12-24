export type SourceKind =
  | "feed"
  | "github-releases"
  | "github-issues"
  | "github-search"
  | "hn"
  | "reddit"
  | "discourse"
  | "cask"
  | "eol"
  | "go-dl"
  | "rust-manifest"
  | "ghsa"
  | "html"
  // A search the owner saved, its words in params.q: each run makes that one search and keeps the result pages that give their own date.
  | "search"
  // A morning digest's own kinds (src/digest/sources.ts): addresses code maps to a JSON service and never opens as a page.
  | "calendar"
  | "forecast"
  | "team";

export interface SourceDef {
  // Short and unique within a briefing; what the log and the not-reached line call it.
  id: string;
  label: string;
  kind: SourceKind;
  url: string;
  // Read first, and given the room in the excerpt budget before the rest.
  official: boolean;
  // A community site that refuses a request, or a page that is blocked on purpose,
  // is left out with a line saying so; it does not make a run partial.
  optional?: boolean;
  // What the latest version of this source is called in the version line.
  version?: string;
  // Kind-specific: a ghsa match, a hn query, an eol cycle choice.
  params?: Record<string, string>;
}

export interface BriefingDef {
  // Lower case, one word: what the owner types.
  name: string;
  title: string;
  // 0 is Sunday.
  days: number[];
  // HH:MM, America/New_York.
  time: string;
  enabled: boolean;
  // What the routine does each time: at most 4,000 characters, line breaks kept. Replaces the scope of a briefing.
  prompt: string;
  // The same words as prompt, written with every save because the previous release reads this field.
  scope: string;
  // With a date the routine goes out once, on that date (YYYY-MM-DD, New York), then turns off.
  // The previous release reads days and time, so they still name that day's weekday and the time.
  date?: string;
  // The New York day the routine was made. A slot before it was never due, so it is never missed.
  created?: string;
  sources: SourceDef[];
  // Which save of the routine this is: every save writes a new one, so a run that began with an earlier save (or before the routine
  // was deleted and made again) can tell it is no longer the routine's own run. Rows saved before this field have none.
  rev?: string;
}

// One thing a source said, as the writer sees it and as the checks read it.
export interface Item {
  // The number the writer cites.
  n: number;
  source: string;
  official: boolean;
  title: string;
  url: string;
  // ISO time or date; absent for a page that has no dates, such as a snapshot.
  date?: string;
  text: string;
  // Older than the window, kept only for a story that still dominates.
  before?: boolean;
  // A version fact: the label and value the version line is made from.
  version?: { label: string; value: string };
}

export interface BriefingSlot {
  name: string;
  days: number[];
  time: string;
  date?: string;
  // When the last briefing of this name went out; null before the first.
  lastSent: string | null;
}
