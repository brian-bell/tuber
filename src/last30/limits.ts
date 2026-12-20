// What one 30-day question may spend and read. The engine is the last30days skill at one pinned commit; setup
// fetches exactly that commit, and a change to it is a reviewed change to these two lines and to setup.
export const ENGINE_VERSION = "5.1.0";
export const ENGINE_COMMIT = "c947908e14d51f2c1b6232281ca857d97718cb2d";
export const ENGINE_REPO = "https://github.com/mvanhorn/last30days-skill";

// The only hosts the engine's proxy opens, always port 443. Reddit itself refuses this machine, so its threads
// come from the Arctic Shift archive; api.x.ai is where the owner's xAI key searches X, and the engine's other sources have no key.
export const ENGINE_HOSTS: readonly string[] = ["arctic-shift.photon-reddit.com", "hn.algolia.com", "hacker-news.firebaseio.com", "api.github.com", "gamma-api.polymarket.com", "api.x.ai"];

export const LAST30_LIMITS = {
  windowDays: 30,
  // The engine is stopped by its own host after this, and the client gives up a little later.
  engineMs: 100_000,
  engineWaitMs: 108_000,
  // The X-only run is stopped sooner, so a slow X search leaves the engine's other sources their time.
  xMs: 90_000,
  // The whole answer, from the owner's message; the writer and the fallback list are cut to fit before it.
  totalMs: 180_000,
  // The step that names communities, and the writer: each is one model call with no tools.
  communitiesMs: 15_000,
  writerMs: 60_000,
  // Time left for the reply to be made and sent once the writer's step ends.
  replyMs: 6_000,
  communities: 4,
  newsItems: 10,
  youtubeItems: 10,
  commentedVideos: 3,
  commentsPerVideo: 2,
  // What the writer is shown.
  writerItems: 60,
  writerBytes: 32 * 1024,
  writerClaims: 8,
  perEngineSource: 12,
  xItems: 10,
  engineAnswerBytes: 8 * 1024 * 1024,
  fallbackItems: 12,
} as const;

export const DAY_MS = 86_400_000;
