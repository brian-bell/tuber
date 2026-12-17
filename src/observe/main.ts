// Answers a person's agent over stdio, started by the reader's own SSH key as the
// account tuber-status: see deploy/setup.sh.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./server.js";

await buildServer().connect(new StdioServerTransport());
