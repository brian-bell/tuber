// Lookup budgets are enforced at the search and page boundaries; the ledger enforces the rolling search cap.
export const RESEARCH_LIMITS = {
  searchesPerTurn: 2,
  fetchesPerTurn: 8,
  // The public browser service refuses a connection beyond the MaxConnections of its socket unit, so a third page opened beside
  // two others would wait up to three seconds of its own time limit for one of them to end, and then fail unread.
  pagesAtOnce: 2,
  searchesPerWindow: 900,
  // The share of those that routines may spend together, so a scheduled run cannot use up what the owner's questions need.
  // 350: the morning digest's 10 a morning (300 in 30 days) and a weekly routine's three saved searches on up to five Mondays (15) fit, with 35 to spare.
  routineSearchesPerWindow: 350,
  windowMs: 30 * 86_400_000,
  // One lookup runs at a time, outside the chat queue, and is stopped after this.
  deadlineMs: 90_000,
  // One page may take this long, so time is left within the deadline for an official alternative.
  pageMs: 8_000,
  // The public-only browser reads a page as it stands this long after it starts, so a page that never stops loading is
  // still read within pageMs; the rest of pageMs is for the browser's start and the answer's trip back.
  renderBudgetMs: 6_500,
  // The plain request that comes first has this long; a page it cannot read goes on to the browser with what is left of renderBudgetMs.
  plainMs: 3_000,
  // Everything a model may read in one reader call, headers included.
  evidenceBytes: 8 * 1024,
  // A page older than this, for a question about now, is said to be old.
  staleMs: 3 * 86_400_000,
} as const;

// Marks the facts a lookup leaves in the conversation, so a follow-up finds its topic.
export const TOPIC_MARK = "Public search:";
