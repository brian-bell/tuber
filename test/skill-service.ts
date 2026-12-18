import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { socketTransform, type Transform } from "../src/skills/sandbox.js";

// Stands in for systemd's tuber-skill.socket: one host process per connection,
// with the connection as its standard input and output. Tests run from dist/test.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const UNIT = join(ROOT, "deploy", "systemd", "tuber-skill@.service");
const HOST = join(ROOT, "dist", "src", "skills", "host.js");

// The unit's own node flags, with its install paths swapped for this checkout's.
function hostCommand(): string[] {
  const line = readFileSync(UNIT, "utf8").split("\n").find((entry) => entry.startsWith("ExecStart="))!;
  const [, ...flags] = line.slice("ExecStart=".length).split(" ");
  return [
    process.execPath,
    ...flags.slice(0, -1).map((flag) => (flag === "--allow-fs-read=/opt/tuber" ? `--allow-fs-read=${ROOT}` : flag)),
    HOST,
  ];
}

// The unit's sandbox directives as systemd-run properties. What differs here is
// only what a per-user manager cannot do (its own account, the socket as
// standard input), where this checkout's node and files are bound in place of
// /opt/tuber, and a shared /tmp so that the disposable fixtures are hidden by the
// unit's empty root and nothing else.
// systemd splits a path list at spaces, so a path is quoted.
export const listPath = (path: string): string => `"${path.replace(/(["\\])/g, "\\$1")}"`;

export function unitProperties(): string[] {
  const skipped = new Set(["User", "ExecStart", "StandardInput", "StandardOutput", "StandardError", "PrivateTmp"]);
  const properties: string[] = ["-p", "PrivateTmp=no"];
  let inService = false;
  for (const raw of readFileSync(UNIT, "utf8").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) inService = line === "[Service]";
    if (!inService || !line || line.startsWith("#") || !line.includes("=")) continue;
    const [key, ...rest] = line.split("=");
    if (skipped.has(key!)) continue;
    let value = rest.join("=");
    if (key === "BindReadOnlyPaths") value = value.replace("-/opt/tuber", `${listPath(dirname(dirname(process.execPath)))} ${listPath(ROOT)}`);
    properties.push("-p", `${key}=${value}`);
  }
  return properties;
}

export function systemdRunUsable(): boolean {
  // Fixed, known-good directives that need a mount namespace, none taken from the
  // unit: a hosted runner can run a user manager yet refuse the namespace (status 226),
  // while a mistake in unitProperties() must fail its tests, not skip them.
  const probe = spawnSync("systemd-run", ["--user", "--pipe", "--wait", "--quiet", "-p", "TemporaryFileSystem=/:ro", "-p", "BindReadOnlyPaths=/usr -/lib -/lib64 -/bin", "-p", "PrivateTmp=no", "/usr/bin/true"], { stdio: "ignore" });
  return probe.status === 0;
}

// Where generated code runs under the unit's directives, or why a test of that cannot. A hosted CI run never
// falls back to a plain child, which would run a draft's transform with the runner's credentials and network:
// it fails instead of skipping.
export function isolationSkip(usable = systemdRunUsable(), env: NodeJS.ProcessEnv = process.env): false | string {
  if (usable) return false;
  if (env.GITHUB_ACTIONS === "true") throw new Error("hosted CI must run generated code under the unit's directives, and this runner cannot");
  return "no per-user systemd here";
}

export interface Service {
  transform: Transform;
  close(): Promise<void>;
}

// Under the unit's own directives wherever a per-user systemd allows them, which is where a
// draft's transform must not reach the runner's credentials or network; elsewhere a plain child with an empty environment,
// which tests what the host does with a transform.
export async function startService(isolated = isolationSkip() === false): Promise<Service> {
  const folder = mkdtempSync(join(tmpdir(), "tuber-skill-service-"));
  const path = join(folder, "skill.sock");
  const command = hostCommand();
  const server: Server = createServer({ allowHalfOpen: true }, (connection) => {
    const child = isolated
      ? spawn("systemd-run", ["--user", "--pipe", "--wait", "--quiet", ...unitProperties(), ...command], { stdio: ["pipe", "pipe", "ignore"] })
      : spawn(command[0]!, command.slice(1), { stdio: ["pipe", "pipe", "ignore"], env: {} });
    connection.pipe(child.stdin);
    child.stdout.pipe(connection);
    child.on("close", () => connection.end());
    connection.on("error", () => child.kill("SIGKILL"));
    child.stdin.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    transform: socketTransform(path),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          rmSync(folder, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}

// A skill folder under a fresh library root, as an installed release holds it.
export function install(manifest: Record<string, unknown>, files: Record<string, string> = {}, slug = "demo"): string {
  const root = mkdtempSync(join(tmpdir(), "tuber-skills-"));
  const folder = join(root, slug);
  mkdirSync(folder);
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(folder, "examples.json"), files["examples.json"] ?? JSON.stringify({ examples: [{ name: "one", input: "", output: [] }] }));
  for (const [name, text] of Object.entries(files)) if (name !== "examples.json") writeFileSync(join(folder, name), text);
  return root;
}

export const MANIFEST = {
  schema: 1,
  slug: "demo",
  version: "1.0.0",
  title: "Demo",
  description: "A demonstration.",
  effect: "preview",
  input: { maxChars: 1000 },
  steps: [{ op: "extract-links" }, { op: "number" }],
  examples: "examples.json",
};

// A skill whose one transform has the given source, with its hash in the manifest.
export function withTransform(source: string, to: "links" | "lines" = "lines"): string {
  return install(
    {
      ...MANIFEST,
      steps: [{ op: "extract-links" }, { op: "transform", from: "links", to }],
      transform: { file: "transform.ts", sha256: createHash("sha256").update(source).digest("hex") },
    },
    { "transform.ts": source },
  );
}
