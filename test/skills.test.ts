import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checkExamples, loadSkills, SKILLS_DIR, runNamed } from "../src/skills/registry.js";
import { SkillError } from "../src/skills/runtime.js";
import { socketTransform } from "../src/skills/sandbox.js";
import { install, MANIFEST, startService, systemdRunUsable, listPath, unitProperties, withTransform, type Service } from "./skill-service.js";

// Intent: the TUBE-40 plan's skill runtime: a versioned, schema-checked manifest
// with allowlisted bounded operations, one effect (a preview), an optional
// offline typed transform and checked examples; and the task's ask to prove a
// preview-only skill and the refusal of invalid output or unauthorized effects.

let service: Service;
before(async () => {
  service = await startService();
});
after(() => service.close());

async function runDemo(root: string, text = "https://a.com/x"): Promise<string> {
  const library = loadSkills(service.transform, root);
  assert.deepEqual(library.problems, []);
  return runNamed(library, "demo", text);
}

test("every installed skill loads and gives the output of each of its examples", async () => {
  const library = loadSkills(service.transform, SKILLS_DIR);

  assert.deepEqual(library.problems, []);
  assert.deepEqual(library.skills.map((skill) => skill.manifest.slug), readdirSync(SKILLS_DIR).sort());
  for (const skill of library.skills) assert.deepEqual(await checkExamples(skill, service.transform), [], skill.manifest.slug);
});

test("a skill whose example expects other output fails its check", async () => {
  const root = install(MANIFEST, {
    "examples.json": JSON.stringify({ examples: [{ name: "wrong", input: "https://a.com/x", output: ["1. https://b.com"] }] }),
  });

  const failures = await checkExamples(loadSkills(service.transform, root).skills[0]!, service.transform);

  assert.equal(failures.length, 1);
  assert.match(failures[0]!, /demo: "wrong" gave \["1\. https:\/\/a\.com\/x"\]/);
});

test("the numbered-links skill previews the distinct links and saves nothing", async () => {
  const library = loadSkills(service.transform, SKILLS_DIR);

  const reply = await runNamed(library, "numbered-links", "Read https://a.com/x, then (https://b.com/y) and https://a.com/x again.");

  assert.equal(reply, "Numbered links (preview, nothing saved)\n1. https://a.com/x\n2. https://b.com/y");
  assert.equal(await runNamed(library, "numbered-links", "no links"), "Numbered links (preview, nothing saved)\nNothing to show.");
});

test("the host-summary skill counts links by site in its offline transform", async () => {
  const reply = await runNamed(loadSkills(service.transform, SKILLS_DIR), "host-summary", "https://www.a.com/1 https://a.com/2 https://b.org/3 not-a-link");

  assert.equal(reply, "Links by site (preview, nothing saved)\na.com: 2\nb.org: 1");
});

test("a skill is refused with its reason when its manifest asks for more than a preview", () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["an effect other than a preview", { ...MANIFEST, effect: "delete-reading" }, /effect/],
    ["an operation outside the allowlist", { ...MANIFEST, steps: [{ op: "fetch-url" }] }, /steps\.0/],
    ["a permission key", { ...MANIFEST, permissions: ["network"] }, /permissions|Unrecognized/],
    ["a newer format", { ...MANIFEST, schema: 2 }, /schema/],
    ["a bad slug", { ...MANIFEST, slug: "../demo" }, /slug/],
    ["steps that do not end in lines", { ...MANIFEST, steps: [{ op: "extract-links" }] }, /last step must give lines/],
    ["a step handed the wrong type", { ...MANIFEST, steps: [{ op: "number" }] }, /cannot take text/],
    ["a larger take than a preview holds", { ...MANIFEST, steps: [{ op: "split-lines" }, { op: "take", count: 51 }] }, /count/],
    ["a transform step with no transform file", { ...MANIFEST, steps: [{ op: "extract-links" }, { op: "transform", from: "links", to: "lines" }] }, /needs a transform file/],
  ];
  for (const [name, manifest, reason] of cases) {
    const { skills, problems } = loadSkills(service.transform, install(manifest));
    assert.deepEqual(skills, [], name);
    assert.match(problems[0]?.reason ?? "", reason, name);
  }
});

test("a skill whose manifest names another folder, or a changed transform, is not installed", () => {
  const source = "export function transform(links: string[]): string[] { return links; }";
  const tampered = install(
    { ...MANIFEST, steps: [{ op: "extract-links" }, { op: "transform", from: "links", to: "lines" }], transform: { file: "transform.ts", sha256: "0".repeat(64) } },
    { "transform.ts": source },
  );

  assert.match(loadSkills(service.transform, tampered).problems[0]?.reason ?? "", /not the one the manifest names/);
  assert.match(loadSkills(service.transform, install(MANIFEST, {}, "other")).problems[0]?.reason ?? "", /does not match its folder/);
});

test("a transform file must export function transform, and only that, as a module", async () => {
  const refused: Record<string, string> = {
    "an import": 'import { readFileSync } from "node:fs";\nexport function transform(l: string[]): string[] { return l; }',
    "a second export": "export function transform(l: string[]): string[] { return l; }\nexport const extra = 1;",
    "a function that is not exported": "function transform(l: string[]): string[] { return l; }",
    "a default export": "export default function transform(l: string[]): string[] { return l; }",
  };
  for (const [name, source] of Object.entries(refused)) {
    await assert.rejects(runDemo(withTransform(source)), (err: unknown) => err instanceof SkillError && err.code === "failed", name);
  }
});

test("a transform's text that looks like module syntax is only text, and an exported arrow function is the entry", async () => {
  const source = [
    "const note = `",
    "  import { x } from 'y';",
    "  export const z = 1;",
    "`;",
    "    export const transform = (links: string[]): string[] => [note.trim().split('\\n')[0]!, String(links.length)];",
  ].join("\n");

  assert.equal(await runDemo(withTransform(source)), "Demo (preview, nothing saved)\nimport { x } from 'y';\n1");
});

test("a transform file with a syntax error is not installed", () => {
  assert.ok(loadSkills(service.transform, withTransform("export function transform(links: string[]) { return [ ")).problems.length === 1);
});

test("the loader reads only regular files inside the skill's folder, whole, and no more than its cap", () => {
  const source = "export function transform(links: string[]): string[] { return links; }";
  const manifest = {
    ...MANIFEST,
    steps: [{ op: "extract-links" }, { op: "transform", from: "links", to: "lines" }],
    transform: { file: "transform.ts", sha256: createHash("sha256").update(source).digest("hex") },
  };
  const outside = join(mkdtempSync(join(tmpdir(), "tuber-outside-")), "outside.txt");
  writeFileSync(outside, source);
  const reasons = (root: string) => loadSkills(service.transform, root).problems.map((problem) => problem.reason).join(" ");

  const linkedTransform = install(manifest, {});
  symlinkSync(outside, join(linkedTransform, "demo", "transform.ts"));
  assert.match(reasons(linkedTransform), /ELOOP|symbolic link/i);

  const linkedManifest = install(manifest, { "transform.ts": source });
  const folder = join(linkedManifest, "demo");
  writeFileSync(outside, JSON.stringify(manifest));
  spawnSync("rm", [join(folder, "manifest.json")]);
  symlinkSync(outside, join(folder, "manifest.json"));
  assert.match(reasons(linkedManifest), /ELOOP|symbolic link/i);

  const pipe = install(manifest, { "transform.ts": source });
  spawnSync("rm", [join(pipe, "demo", "examples.json")]);
  spawnSync("mkfifo", [join(pipe, "demo", "examples.json")]);
  assert.match(reasons(pipe), /not a regular file/);

  const large = install(manifest, { "transform.ts": source });
  writeFileSync(join(large, "demo", "examples.json"), " ".repeat(64 * 1024 + 1));
  assert.match(reasons(large), /larger than 65536 bytes/);

  const linkedFolder = mkdtempSync(join(tmpdir(), "tuber-skills-"));
  symlinkSync(join(install(MANIFEST), "demo"), join(linkedFolder, "demo"));
  assert.deepEqual(loadSkills(service.transform, linkedFolder), { skills: [], problems: [], transform: service.transform });
});

test("the transform's hash is of its bytes: a file that is not text is refused as changed or unreadable, never run", () => {
  const bytes = Buffer.from([0xff, 0xfe, 0x41]);
  const root = install(
    {
      ...MANIFEST,
      steps: [{ op: "extract-links" }, { op: "transform", from: "links", to: "lines" }],
      transform: { file: "transform.ts", sha256: createHash("sha256").update(bytes).digest("hex") },
    },
    {},
  );
  writeFileSync(join(root, "demo", "transform.ts"), bytes);

  const { skills, problems } = loadSkills(service.transform, root);

  assert.deepEqual(skills, []);
  assert.doesNotMatch(problems[0]?.reason ?? "", /not the one the manifest names/);
  assert.equal(problems.length, 1);
});

test("a transform's output that is not a short list of plain lines is refused, and nothing is shown", async () => {
  const bodies: Record<string, string> = {
    "an object with an effect": 'return { delete: "rd_essay", lines: [] } as unknown as string[];',
    "a number list": "return [1, 2] as unknown as string[];",
    "a nested list": 'return [["a"]] as unknown as string[];',
    "a line with a newline": 'return ["one\\ntwo"];',
    "a line with an escape character": 'return ["\\u001b[31mred"];',
    "a line over 1000 characters": 'return ["x".repeat(1001)];',
    "more than 50 lines": 'return Array.from({ length: 51 }, (_, i) => "line " + i);',
    "more than 500 items": 'return Array.from({ length: 501 }, (_, i) => "line " + i);',
    "nothing at all": "return undefined as unknown as string[];",
  };
  for (const [name, body] of Object.entries(bodies)) {
    const root = withTransform(`export function transform(links: string[]): string[] {\n${body}\n}`);
    await assert.rejects(runDemo(root), (err: unknown) => err instanceof SkillError && /invalid-output/.test(err.code), name);
  }
});

test("a transform cannot read the process, load a module or reach the network", async () => {
  const secret = "tuber-test-secret-value";
  process.env.TUBER_TEST_SECRET = secret;
  try {
    const root = withTransform(`export function transform(links: string[]): string[] {
      const seen = [typeof process, typeof require, typeof fetch, typeof globalThis.process, typeof URL, typeof Buffer];
      let escaped = "blocked";
      try { escaped = (function () {}).constructor("return typeof process")(); } catch (err) { escaped = "blocked"; }
      return [seen.join(","), escaped];
    }`);

    const reply = await runDemo(root);

    assert.equal(reply, "Demo (preview, nothing saved)\nundefined,undefined,undefined,undefined,undefined,undefined\nblocked");
    assert.doesNotMatch(reply, new RegExp(secret));
  } finally {
    delete process.env.TUBER_TEST_SECRET;
  }
});

test("a transform that loops forever is stopped with a timeout", async () => {
  const root = withTransform("export function transform(links: string[]): string[] { while (true) {} }");

  await assert.rejects(runDemo(root), (err: unknown) => err instanceof SkillError && err.code === "timeout");
});

test("a transform with too much output is refused as output, by its bytes", async () => {
  const root = withTransform('export function transform(links: string[]): string[] { return Array.from({ length: 200 }, () => "é".repeat(1000)); }');

  await assert.rejects(runDemo(root), (err: unknown) => err instanceof SkillError && err.code === "invalid-output" && /too much output/.test(err.message));
});

test("with no skill runner installed, a transform skill does not run and says so", async () => {
  const library = loadSkills(socketTransform(join(mkdtempSync(join(tmpdir(), "tuber-none-")), "none.sock")), SKILLS_DIR);

  await assert.rejects(runNamed(library, "host-summary", "https://a.com/x"), (err: unknown) => err instanceof SkillError && /not installed/.test(err.message));
  assert.match(await runNamed(library, "numbered-links", "https://a.com/x"), /1\. https:\/\/a\.com\/x/);
});

test("a transform that throws gives a plain failure with none of the owner's text in it", async () => {
  const root = withTransform("export function transform(links: string[]): string[] { throw new Error(`failed on ${JSON.stringify(links)}`); }");

  await assert.rejects(runDemo(root, "https://private-marker.example/x"), (err: unknown) => {
    assert.ok(err instanceof SkillError);
    assert.equal(err.message, "step 2 (transform): the transform threw.");
    return true;
  });
});

test("text longer than a skill reads is refused before anything runs", async () => {
  const library = loadSkills(service.transform, install(MANIFEST));

  await assert.rejects(runNamed(library, "demo", "x".repeat(1001)), (err: unknown) => err instanceof SkillError && err.code === "input-too-long");
});

test("an unknown skill gets its name back and a pointer to the list", async () => {
  assert.match(await runNamed(loadSkills(service.transform, SKILLS_DIR), "nope", ""), /There is no skill called nope/);
});

// Intent: the plan's "offline, nonprivileged sandbox with no secrets, host mounts
// or Tuber sockets", at the boundary that enforces it: the unit's own directives,
// run by systemd with disposable stand-ins for the network, the agent's socket
// and its files. The same probe run with no sandbox reaches all of them.
const PROBE = `
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const [port, socket, file] = process.argv.slice(1);
const abstract = "\\0" + process.argv[4];
const tries = {
  tcp: (done) => net.connect(Number(port), "127.0.0.1").on("connect", () => done("reached")).on("error", (e) => done(e.code)),
  abstract: (done) => net.connect(abstract).on("connect", () => done("reached")).on("error", (e) => done(e.code)),
  unix: (done) => net.connect(socket).on("connect", () => done("reached")).on("error", (e) => done(e.code)),
};
const out = { file: "", secretEnv: "TUBER_TEST_SECRET" in process.env, interfaces: [] };
try { out.interfaces = Object.keys(os.networkInterfaces()); } catch (e) { out.interfaces = ["blocked"]; }
try { out.file = fs.readFileSync(file, "utf8"); } catch (e) { out.file = e.code; }
tries.tcp((tcp) => tries.unix((unix) => tries.abstract((abs) => { out.tcp = tcp; out.unix = unix; out.abstract = abs; console.log(JSON.stringify(out)); process.exit(0); })));
`;

async function probe(sandboxed: boolean): Promise<Record<string, unknown>> {
  const folder = mkdtempSync(join(tmpdir(), "tuber-fixture-"));
  const secretFile = join(folder, "token.txt");
  const socketPath = join(folder, "agent.sock");
  writeFileSync(secretFile, "disposable-token");
  const tcp = createServer((c) => c.end());
  const unix = createServer((c) => c.end());
  const abstract = createServer((c) => c.end());
  // Machine-wide, so named for this run: other checkouts may probe at the same time.
  const abstractName = `tuber-ipc-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await new Promise<void>((r) => abstract.listen(`\0${abstractName}`, r));
  await Promise.all([new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r)), new Promise<void>((r) => unix.listen(socketPath, r))]);
  const port = (tcp.address() as { port: number }).port;
  process.env.TUBER_TEST_SECRET = "disposable-secret";
  try {
    const command = [process.execPath, "-e", PROBE, String(port), socketPath, secretFile, abstractName];
    const child = sandboxed
      ? spawn("systemd-run", ["--user", "--pipe", "--wait", "--quiet", ...unitProperties(), ...command], { stdio: ["ignore", "pipe", "pipe"] })
      : spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    assert.ok(out.trim(), `the probe gave no answer: ${err}`);
    return JSON.parse(out.trim().split("\n").pop()!);
  } finally {
    delete process.env.TUBER_TEST_SECRET;
    tcp.close();
    unix.close();
    abstract.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

test("with no sandbox the probe reaches a local server, a socket and a file", async () => {
  const seen = await probe(false);

  assert.equal(seen.tcp, "reached");
  assert.equal(seen.unix, "reached");
  assert.equal(seen.abstract, "reached");
  assert.equal(seen.file, "disposable-token");
  assert.equal(seen.secretEnv, true);
});

test("under the unit's directives the same probe reaches no network, socket, abstract socket or file", { skip: systemdRunUsable() ? false : "no per-user systemd here" }, async () => {
  const seen = await probe(true);

  assert.equal(seen.tcp === "reached", false, `loopback: ${String(seen.tcp)}`);
  assert.equal(seen.unix === "reached", false, `socket: ${String(seen.unix)}`);
  assert.equal(seen.abstract === "reached", false, `abstract socket: ${String(seen.abstract)}`);
  assert.notEqual(seen.file, "disposable-token");
  assert.equal(seen.secretEnv, false);
  assert.deepEqual((seen.interfaces as string[]).filter((name) => name !== "lo" && name !== "blocked"), []);
});

test("under the unit's directives a run that takes more memory than the unit allows is killed, and one within it is not", { skip: systemdRunUsable() ? false : "no per-user systemd here" }, () => {
  const allocate = (megabytes: number) => {
    const script = `const b = Buffer.alloc(${megabytes}e6, 1); let s = 0; for (let i = 0; i < b.length; i += 4096) s += b[i]; console.log("allocated");`;
    return spawnSync("systemd-run", ["--user", "--pipe", "--wait", ...unitProperties(), process.execPath, "-e", script], { encoding: "utf8" });
  };

  const within = allocate(100);
  const beyond = allocate(400);

  assert.equal(within.status, 0);
  assert.match(within.stdout, /allocated/);
  assert.notEqual(beyond.status, 0);
  assert.match(beyond.stderr, /oom-kill/);
  assert.doesNotMatch(beyond.stdout, /allocated/);
});

test("under the unit's directives the real service runs a transform skill and refuses what a transform cannot be trusted to give", { skip: systemdRunUsable() ? false : "no per-user systemd here" }, async () => {
  const isolated = await startService(true);
  try {
    const library = loadSkills(isolated.transform, SKILLS_DIR);
    for (const skill of library.skills) assert.deepEqual(await checkExamples(skill, isolated.transform), [], skill.manifest.slug);

    const cases: Record<string, [string, RegExp]> = {
      "a thrown null": ["export function transform(l: string[]): string[] { throw null; }", /transform threw/],
      "a thrown undefined": ["export function transform(l: string[]): string[] { throw undefined; }", /transform threw/],
      "a result that is not JSON": ["export function transform(l: string[]): string[] { return [1n] as unknown as string[]; }", /cannot be sent as JSON/],
      "a circular result": ["export function transform(l: string[]): string[] { const a: unknown[] = []; a.push(a); return a as unknown as string[]; }", /cannot be sent as JSON/],
    };
    for (const [name, [source, message]] of Object.entries(cases)) {
      const loaded = loadSkills(isolated.transform, withTransform(source));
      await assert.rejects(runNamed(loaded, "demo", "https://a.com/x"), (err: unknown) => err instanceof SkillError && message.test(err.message), name);
    }
  } finally {
    await isolated.close();
  }
});

// Intent: the plan's "generated code must not execute in Tuber's credential-bearing
// process": what the runner service answers is data from generated code, so a
// reply of any other shape is an ordinary skill error and never stops the bot.
test("an answer from the runner that is not a reply is a skill error, not a crash", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-fake-runner-"));
  const answers = ["null", "[]", '{"ok":true}', '{"ok":false,"code":"other","error":"x"}', '{"ok":true,"output":"[1', "", '{"ok":true,"output":"[\\"x\\"]","extra":1}'];
  for (const [index, answer] of answers.entries()) {
    const path = join(folder, `${index}.sock`);
    const server = createServer((connection) => connection.on("data", () => {}).on("end", () => connection.end(answer)));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const library = loadSkills(socketTransform(path), SKILLS_DIR);
    try {
      await assert.rejects(runNamed(library, "host-summary", "https://a.com/x"), (err: unknown) => err instanceof SkillError && err.code === "failed", answer);
    } finally {
      server.close();
    }
  }
});

test("a registry reached through a link, or a skill folder that is one, reads nothing", () => {
  const real = install(MANIFEST);
  const link = join(mkdtempSync(join(tmpdir(), "tuber-link-")), "generated");
  symlinkSync(real, link);

  assert.deepEqual(loadSkills(service.transform, link).skills, []);
  assert.match(loadSkills(service.transform, link).problems[0]?.reason ?? "", /reached through a link/);
  assert.deepEqual(loadSkills(service.transform, real).problems, []);
});

test("a bind path with a space reaches the unit's mount list whole", { skip: systemdRunUsable() ? false : "no per-user systemd here" }, () => {
  const folder = join(mkdtempSync(join(tmpdir(), "tuber space ")), "bound");
  mkdirSync(folder);
  writeFileSync(join(folder, "f"), "bound");
  const nodeFolder = join(process.execPath, "..", "..");

  const run = spawnSync(
    "systemd-run",
    ["--user", "--pipe", "--wait", "--quiet", "-p", "TemporaryFileSystem=/:ro", "-p", `BindReadOnlyPaths=/usr /lib /lib64 ${listPath(nodeFolder)} ${listPath(folder)}`, process.execPath, "-e", 'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))', join(folder, "f")],
    { encoding: "utf8" },
  );

  assert.equal(run.stdout, "bound");
});
