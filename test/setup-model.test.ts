import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODEL } from "../src/config.js";
import { Ledger } from "../src/ledger.js";

// Intent: the owner's report that setup ran and the chat model was still
// google:gemini-3.8-flash with no key, after a trial chose it by chat and its end
// removed the Google key. Setup puts a model with a key to the owner, under the
// rule "No automatic fallback between providers": with no answer it changes nothing.

const script = fileURLToPath(new URL("../src/setup-model.js", import.meta.url));

// The settings as setup leaves them when a trial has ended: its Google key gone,
// the Anthropic and OpenAI keys kept, and the trial's choice still in the ledger.
function installed(t: TestContext, chosen: string) {
  const dir = mkdtempSync(join(tmpdir(), "tuber-setup-model-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = join(dir, "tuber.env");
  writeFileSync(
    env,
    [
      "TUBER_TELEGRAM_TOKEN=123456:telegram-token-000000",
      "TUBER_TELEGRAM_OWNER_ID=4242",
      "ANTHROPIC_API_KEY=anthropic-key-000000",
      "OPENAI_API_KEY=openai-key-000000",
      `TUBER_STATE_DIR=${join(dir, "state")}`,
      "",
    ].join("\n"),
  );
  const store = Ledger.open(join(dir, "state"));
  store.setSetting("model", chosen);
  store.close();
  const run = (mode: string, input = "") =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `--env-file=${env}`, script, mode], {
      env: { PATH: process.env.PATH },
      input,
      encoding: "utf8",
      timeout: 20_000,
    });
  const model = () => {
    const reader = Ledger.open(join(dir, "state"));
    try {
      return reader.setting("model");
    } finally {
      reader.close();
    }
  };
  return { run, model };
}

test("a chosen model without its key is replaced by the owner's answer", (t) => {
  const enter = installed(t, "google:gemini-3.8-flash");
  assert.equal(enter.run("check").status, 3);
  const asked = enter.run("ask", "\n");
  assert.equal(asked.status, 0);
  assert.match(asked.stdout, /google:gemini-3\.8-flash, but there is no key for google/);
  assert.match(asked.stdout, /Providers with a key: anthropic, openai/);
  assert.equal(enter.model(), DEFAULT_MODEL);
  assert.equal(enter.run("check").status, 0);

  const typed = installed(t, "google:gemini-3.8-flash");
  const answered = typed.run("ask", "xai:grok-4.7\nopenai:gpt-5.6-terra\n");
  assert.match(answered.stdout, /There is no key for xai\./);
  assert.equal(typed.model(), "openai:gpt-5.6-terra");
});

test("with no answer, or s, the chosen model stays", (t) => {
  for (const input of ["", "s\n"]) {
    const kept = installed(t, "google:gemini-3.8-flash");
    assert.equal(kept.run("ask", input).status, 0, JSON.stringify(input));
    assert.equal(kept.model(), "google:gemini-3.8-flash", JSON.stringify(input));
  }
});

test("a chosen model with its key is not asked about", (t) => {
  const keyed = installed(t, "openai:gpt-5.6-terra");
  assert.equal(keyed.run("check").status, 0);
  const asked = keyed.run("ask", "\n");
  assert.equal(asked.stdout, "");
  assert.equal(keyed.model(), "openai:gpt-5.6-terra");
});
