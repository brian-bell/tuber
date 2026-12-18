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
  | "html";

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
  scope: string;
  sources: SourceDef[];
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
  // When the last briefing of this name went out; null before the first.
  lastSent: string | null;
}
