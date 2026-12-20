// What one lookup may spend. The per-turn caps are enforced where each call is made
// (run.ts), the rolling cap by the ledger, so no path can search or open a page without
// taking from them.
export const RESEARCH_LIMITS = {
  searchesPerTurn: 2,
  fetchesPerTurn: 3,
  searchesPerWindow: 100,
  windowMs: 30 * 86_400_000,
  // One lookup runs at a time, outside the chat queue, and is stopped after this.
  deadlineMs: 30_000,
  // One page may take this long, so time is left within the deadline for an official alternative.
  pageMs: 8_000,
  // The public-only browser reads a page as it stands this long after it starts, so a page that never stops loading is
  // still read within pageMs; the rest of pageMs is for the browser's start and the answer's trip back.
  renderBudgetMs: 6_500,
  // Everything a model may read of public pages in one lookup, headers included.
  evidenceBytes: 8 * 1024,
  // A page older than this, for a question about now, is said to be old.
  staleMs: 3 * 86_400_000,
} as const;

// Marks the facts a lookup leaves in the conversation, so a follow-up finds its topic.
export const TOPIC_MARK = "Public search:";
