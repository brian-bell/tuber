import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODEL } from "../src/config.js";
import { Ledger } from "../src/ledger.js";

// Intent: the rule "No automatic fallback between providers", with the gateway as the only way to a
// model. Setup puts a setting that names no catalog id, or a gateway with no token, to the owner:
// with no answer it changes nothing.

const script = fileURLToPath(new URL("../src/setup-model.js", import.meta.url));

// The settings as setup leaves them, with the gateway's token unless withoutToken, and a model chosen.
function installed(t: TestContext, chosen: string, withoutToken = false, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "tuber-setup-model-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = join(dir, "tuber.env");
  writeFileSync(
    env,
    [
      "TUBER_TELEGRAM_TOKEN=123456:telegram-token-000000",
      "TUBER_TELEGRAM_OWNER_ID=4242",
      "CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef",
      ...(withoutToken ? [] : ["TUBER_CLOUDFLARE_AI_TOKEN=cf-gateway-000000"]),
      `TUBER_STATE_DIR=${join(dir, "state")}`,
      ...extra,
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

test("a setting that is no catalog id is replaced by the owner's answer", (t) => {
  const enter = installed(t, "not a model");
  assert.equal(enter.run("check").status, 3);
  const asked = enter.run("ask", "\n");
  assert.equal(asked.status, 0);
  assert.match(asked.stdout, /not a model is not a company\/model catalog id/);
  assert.equal(enter.model(), DEFAULT_MODEL);
  assert.equal(enter.run("check").status, 0);

  const typed = installed(t, "not a model");
  const answered = typed.run("ask", "grok 4\nopenai/gpt-5.6-terra\n");
  assert.match(answered.stdout, /grok 4 is not a company\/model catalog id\./);
  assert.equal(typed.model(), "openai/gpt-5.6-terra");
});

test("without a gateway token the model is not changed, whatever is typed", (t) => {
  const bare = installed(t, "anthropic/claude-opus-5.5", true);
  assert.equal(bare.run("check").status, 3);
  const asked = bare.run("ask", "openai/gpt-5.6-terra\n");
  assert.match(asked.stdout, /no Cloudflare account ID and gateway token/);
  assert.equal(bare.model(), "anthropic/claude-opus-5.5");
});

test("with no answer, or s, the chosen model stays", (t) => {
  for (const input of ["", "s\n"]) {
    const kept = installed(t, "not a model");
    assert.equal(kept.run("ask", input).status, 0, JSON.stringify(input));
    assert.equal(kept.model(), "not a model", JSON.stringify(input));
  }
});

test("a chosen catalog id with a gateway token is not asked about", (t) => {
  const keyed = installed(t, "openai/gpt-5.6-terra");
  assert.equal(keyed.run("check").status, 0);
  const asked = keyed.run("ask", "\n");
  assert.equal(asked.stdout, "");
  assert.equal(keyed.model(), "openai/gpt-5.6-terra");
});

// Intent: "A paid trial refuses Auto Router": setup neither keeps, accepts as typed nor offers it as the default.
test("in a paid trial setup refuses Auto Router, typed or offered, and keeps the other choices open", (t) => {
  const trial = installed(t, "anthropic/auto", false, ["TUBER_TRIAL=on", "TUBER_MODEL=auto"]);
  assert.equal(trial.run("check").status, 3);

  const asked = trial.run("ask", "anthropic/auto\n\n");

  assert.match(asked.stdout, /anthropic\/auto is Auto Router, which a paid trial does not use/);
  assert.match(asked.stdout, /Auto Router is not used in a paid trial\./);
  assert.match(asked.stdout, /Enter for anthropic\/claude-opus-5\.5/);
  assert.equal(trial.model(), DEFAULT_MODEL);
});
