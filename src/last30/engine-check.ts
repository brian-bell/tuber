// Run by setup as the agent's account, to say whether a 30-day question reaches the engine and comes back with items.
// One real topic, no communities, so it asks Hacker News, GitHub and Polymarket only.
import { engineClient } from "./engine.js";

const socket = process.argv[2];
if (!socket) throw new Error("usage: engine-check <socket>");
try {
  const result = await engineClient(socket, Date.now)({ topic: "home assistant", subreddits: [] }, AbortSignal.timeout(120_000));
  const read = result.notes.filter((note) => note.state === "read").map((note) => `${note.count} ${note.source}`);
  console.log(read.length > 0 ? `The 30-day engine answered: ${read.join(", ")}.` : "The 30-day engine answered, but found nothing. Check that this computer reaches hn.algolia.com and api.github.com.");
} catch (err) {
  console.log(`The 30-day engine did not answer: ${err instanceof Error ? err.message : "it failed"}`);
}
