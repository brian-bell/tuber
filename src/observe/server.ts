// Answers a person's agent over stdio, read-only, with one tool. Started by the
// reader's own SSH key, as the account tuber-status: see deploy/setup.sh.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { sweepsAnswer } from "./answer.js";

const server = new McpServer({ name: "tuber", version: "1.0.0" });
server.registerTool(
  "sweeps",
  {
    description:
      "When each of Tuber's scheduled jobs last ran and what happened: for the newsletter sweep, the saved-video sweep and the updater, its schedule, last trigger, next run, systemd's result and exit status, whether it is late, the last run's record and the outcomes of its last 10 runs.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => ({ content: [{ type: "text", text: JSON.stringify(await sweepsAnswer()) }] }),
);
await server.connect(new StdioServerTransport());
