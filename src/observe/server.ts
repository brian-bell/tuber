// The reader's one tool, read-only. Built here so a test can ask it over memory
// with sources of its own; main.ts serves it over stdio.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFAULTS, sweepsAnswer, type Sources } from "./answer.js";

export function buildServer(sources: Sources = DEFAULTS): McpServer {
  const server = new McpServer({ name: "tuber", version: "1.0.0" });
  server.registerTool(
    "sweeps",
    {
      description:
        "When each of Tuber's scheduled jobs last ran and what happened: for the newsletter sweep, the saved-video sweep, the briefings and the updater, its schedule, last trigger, next run, systemd's result and exit status, whether it is late, the last run's record and the outcomes of its last 10 runs.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(await sweepsAnswer(sources)) }] }),
  );
  return server;
}
