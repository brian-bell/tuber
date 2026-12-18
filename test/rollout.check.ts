import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not part of `npm test`: it installs Tuber's build route, with its accounts, units,
// guest image and sockets, on a disposable VM, which takes about twenty minutes. Make
// the VM with `test/rollout-vm.sh up <folder>`, source <folder>/env, and run
// `npm run check:rollout`; remove it with `test/rollout-vm.sh down <folder>`. Run it
// after any change to deploy/rollout.sh, deploy/guest/, deploy/claude-hosts.sh, the
// three units it installs or the launcher's paid-use rules (src/build/claude.ts).
//
// It runs the real deploy/rollout.sh, as shipped except for three constants: where the
// Claude Code download comes from, which protocols that fetch may use, and (in a
// second throwaway commit, never the first) the sha256 the download must have. A stand-in
// Claude Code, a script that speaks the stream-json events, is what gets downloaded. Nothing
// is signed in, no real token exists, and the VM has no credential of anyone's.
//
// Intent: the captain's rollout kit for Tuber's /build: install, prove, confirm, on, off and
// undo pinned to one commit that is clean, current and on origin/main; a download whose sha256
// is not pinned is refused; a proof that expired stops `on`; undo removes what install made and
// a reinstall works; the launcher's 30-day confirmation holds only while replies show paid use off.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VM = process.env.TUBER_ROLLOUT_VM ?? "";
const SHELL_PINS = readFileSync(join(ROOT, "deploy", "guest", "build-image.sh"), "utf8");
const pin = (name: string): string => new RegExp(`^${name}=(\\S+)$`, "m").exec(SHELL_PINS)![1]!;
const TOKEN = `fake-${randomBytes(24).toString("hex")}`;
// A bracketed first letter matches the token without the command line (which sudo logs) holding it.
const TOKEN_PATTERN = `[f]${TOKEN.slice(1)}`;
const HOST = "ubuntu@127.0.0.1";
const REPO = "/home/ubuntu/tuber";
const SECOND = 1000;

// Everything that went through the ssh calls, for the one check at the end that the token is nowhere in it.
const seen: string[] = [];

function ssh(script: string, options: { timeoutMs?: number; allowFailure?: boolean } = {}): { status: number; out: string } {
  const run = spawnSync("ssh", [HOST, "bash", "-s"], { input: `set -u\n${script}\n`, encoding: "utf8", timeout: options.timeoutMs ?? 120 * SECOND, maxBuffer: 64 * 1024 * 1024 });
  const out = `${run.stdout}${run.stderr}`;
  seen.push(out);
  if (!options.allowFailure && run.status !== 0) throw new Error(`on the VM: ${script.split("\n")[0]} ... exited ${String(run.status)}:\n${out.slice(-3000)}`);
  return { status: run.status ?? -1, out };
}

function refuseUnlessDisposable(): void {
  if (!VM || process.env.TUBER_UNIT_CHECK_DISPOSABLE !== "yes") {
    console.error("Set up the VM with test/rollout-vm.sh up <folder> and source <folder>/env first: this check installs system accounts, units and sockets, so it runs only on that disposable VM.");
    process.exit(2);
  }
  const marker = ssh("test -e /var/lib/rollout-vm-ready && test \"$(hostname)\" = rollout-vm && echo disposable", { allowFailure: true });
  if (!marker.out.includes("disposable")) {
    console.error("The VM did not answer as the disposable rollout VM.");
    process.exit(2);
  }
}

// The stand-in for Claude Code's executable: the version it is pinned to and the events a call produces.
const FAKE_CLAUDE = `#!/opt/tuber/node/bin/node
const [, , flag] = process.argv;
if (flag === "--version") { console.log("2.1.351 (Claude Code)"); process.exit(0); }
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const scenario = /SCENARIO: (\\w+)/.exec(prompt)?.[1] ?? "proven";
  const out = (e) => console.log(JSON.stringify(e));
  out({ type: "system", subtype: "init", apiKeySource: "oauth" });
  const info = { status: "allowed", isUsingOverage: false };
  if (scenario === "proven") Object.assign(info, { overageStatus: "rejected", overageDisabledReason: "org_level_disabled" });
  if (scenario === "allowed") info.overageStatus = "allowed";
  out({ type: "rate_limit_event", rate_limit_info: info });
  if (scenario === "allowed") setTimeout(() => {}, 30000);
  out({ type: "result", subtype: "success", is_error: false, result: "done", structured_output: { slug: "x", files: [] } });
});
`;

// A request the bot would send, over the real launcher socket, as the bot's own account.
const ASK = (scenario: string): string => `
sudo -u tuber /opt/tuber/node/bin/node --input-type=module -e '
import { socketLauncher } from "/opt/tuber/live/current/dist/src/build/clients.js";
const reply = await socketLauncher("/run/tuber-claude.sock")({ prompt: "SCENARIO: ${scenario}\\nwrite a skill", schema: {}, timeoutMs: 20000 }, AbortSignal.timeout(60000));
console.log("REPLY " + JSON.stringify(reply));'`;

const asked = (scenario: string): { ok: boolean; stop?: string } => {
  const line = ssh(ASK(scenario)).out.split("\n").find((l) => l.startsWith("REPLY "));
  assert.ok(line, `the launcher answered ${scenario}`);
  return JSON.parse(line.slice("REPLY ".length)) as { ok: boolean; stop?: string };
};

function stage(): { a: string; b: string; fakeSha: string } {
  const nodeUrl = pin("NODE_URL");
  const nodeSha = pin("NODE_SHA256");
  ssh(`
set -e
sudo apt-get -o DPkg::Lock::Timeout=600 install -y -qq xz-utils >/dev/null
sudo mkdir -p /opt/tuber/node /opt/tuber/releases /opt/tuber/live
curl -fsSL -o /tmp/node.tar.xz ${nodeUrl}
echo "${nodeSha}  /tmp/node.tar.xz" | sha256sum -c --quiet
sudo tar -xJf /tmp/node.tar.xz -C /opt/tuber/node --strip-components=1 --no-same-owner
getent group tuber >/dev/null || sudo groupadd --system tuber
id tuber >/dev/null 2>&1 || sudo useradd --system -g tuber -d /var/lib/tuber -s /usr/sbin/nologin tuber
sudo install -d -m 0711 /etc/tuber
sudo install -o root -g tuber -m 0640 /dev/null /etc/tuber/tuber.env
echo TUBER_TELEGRAM_OWNER_ID=1 | sudo tee /etc/tuber/tuber.env >/dev/null
printf '[Service]\\nExecStart=/bin/sleep infinity\\n[Install]\\nWantedBy=multi-user.target\\n' | sudo tee /etc/systemd/system/tuber.service >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now tuber.service
sudo mkdir -p /srv/fake && printf '%s' ${shellQuote(FAKE_CLAUDE)} | sudo tee /srv/fake/claude >/dev/null && sudo chmod 0755 /srv/fake/claude
`, { timeoutMs: 300 * SECOND });
  const fakeSha = ssh("sha256sum /srv/fake/claude | cut -d' ' -f1").out.trim();

  // The sources: this checkout's committed files, then dist and the dependencies the units run.
  const archive = spawnSync("git", ["-C", ROOT, "archive", "--format=tar", "HEAD"], { maxBuffer: 256 * 1024 * 1024 });
  assert.equal(archive.status, 0);
  const put = spawnSync("ssh", [HOST, `rm -rf ${REPO} && mkdir -p ${REPO} && tar -x -C ${REPO}`], { input: archive.stdout, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(put.status, 0, "the sources reached the VM");
  const built = spawnSync("tar", ["-C", ROOT, "-c", "dist", "node_modules"], { maxBuffer: 1024 * 1024 * 1024 });
  assert.equal(built.status, 0);
  const upload = spawnSync("ssh", [HOST, "rm -rf /tmp/built && mkdir /tmp/built && tar -x -C /tmp/built"], { input: built.stdout, maxBuffer: 64 * 1024 * 1024, timeout: 600 * SECOND });
  assert.equal(upload.status, 0, "dist and node_modules reached the VM");

  const git = (args: string): string => `git -C ${REPO} -c user.name=rehearsal -c user.email=rehearsal@example.invalid ${args}`;
  // The shipped script, then only the download's address and protocols, then also its sha256.
  const sed = (expr: string, what: string): string => `sed -i ${shellQuote(expr)} ${REPO}/deploy/rollout.sh && ! git -C ${REPO} diff --quiet -- deploy/rollout.sh # ${what}`;
  const out = ssh(`
set -e
sudo rm -rf /srv/origin.git && sudo git init -q --bare -b main /srv/origin.git && sudo chown -R ubuntu /srv/origin.git
cd ${REPO}
git init -q -b main
${git("add -A")}
${git("commit -q -m shipped")}
git remote add origin /srv/origin.git
git push -q origin main
${sed("s|^CLAUDE_URL=.*|CLAUDE_URL=file:///srv/fake/claude|; s|^FETCH_PROTO=.*|FETCH_PROTO='=https,file'|", "address")}
${git("commit -q -am 'rehearsal: download address'")}
git push -q origin main
echo "A $(git rev-parse HEAD)"
${sed(`s|^CLAUDE_SHA256=.*|CLAUDE_SHA256=${fakeSha}|`, "sha")}
${git("commit -q -am 'rehearsal: sha256 of the stand-in'")}
git push -q origin main
echo "B $(git rev-parse HEAD)"
`);
  const a = /^A ([0-9a-f]{40})$/m.exec(out.out)![1]!;
  const b = /^B ([0-9a-f]{40})$/m.exec(out.out)![1]!;
  // A release for each commit, as setup.sh leaves one: the commit's own files and the built code.
  for (const commit of [a, b]) {
    ssh(`
set -e
sudo rm -rf /opt/tuber/releases/${commit}
sudo mkdir -p /opt/tuber/releases/${commit}
git -C ${REPO} archive ${commit} | sudo tar -x -C /opt/tuber/releases/${commit}
sudo cp -r /tmp/built/dist /tmp/built/node_modules /opt/tuber/releases/${commit}/
echo ${commit} | sudo tee /opt/tuber/releases/${commit}/COMMIT >/dev/null
sudo chmod -R a+rX /opt/tuber
`, { timeoutMs: 300 * SECOND });
  }
  return { a, b, fakeSha };
}

const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
const live = (commit: string): void => void ssh(`sudo ln -sfn /opt/tuber/releases/${commit} /opt/tuber/live/current && git -C ${REPO} checkout -q ${commit}`);
const rollout = (command: string, commit: string, options: { input?: string; timeoutMs?: number } = {}): { status: number; out: string } =>
  ssh(`cd ${REPO} && ${options.input === undefined ? "" : `printf '%s\\n' ${shellQuote(options.input)} | `}sudo deploy/rollout.sh ${command} ${commit ? `--commit ${commit}` : ""} 2>&1`, { allowFailure: true, timeoutMs: options.timeoutMs ?? 120 * SECOND });
// The proof's own answer for a guest that stopped badly is only that it did; the VM's memory and the check's journal say why.
function prove(commit: string): { status: number; out: string } {
  const result = rollout("prove", commit, { timeoutMs: 600 * SECOND });
  if (result.status !== 0 && /did not stop cleanly/.test(result.out)) {
    console.error(ssh("free -m; sudo dmesg | grep -i 'out of memory\\|killed process' | tail -5; sudo journalctl -u 'tuber-build-check@*' -n 30 --no-pager; ls -la /var/lib/tuber-build-vm", { allowFailure: true }).out);
  }
  return result;
}
const nothingInstalled = (): void => {
  const state = ssh("for p in /opt/tuber-claude/claude /etc/tuber-claude/claude-token /var/lib/tuber-build-vm/base.qcow2 /etc/tuber-claude/no-overage; do test -e $p && echo \"found $p\"; done; id tuber-claude >/dev/null 2>&1 && echo found account; true").out;
  assert.doesNotMatch(state, /found/, "a refused install changes nothing");
};

function main(): void {
  refuseUnlessDisposable();
  const { a, b, fakeSha } = stage();
  const REAL_PIN = "cfd667c3c11e5d8678bc2230a69553bd3941332fb163b201dca7187584440850";

  // 1. The commit must be the checkout's, clean, on origin/main, and the one running.
  live(b);
  let reply = rollout("install", a);
  assert.notEqual(reply.status, 0);
  assert.match(reply.out, /this checkout is at [0-9a-f]{12}, not [0-9a-f]{12}/, "another commit");
  reply = rollout("install", b.slice(0, 12));
  assert.match(reply.out, /full 40-character commit/, "a short commit");
  ssh(`echo stray >${REPO}/untracked.txt`);
  reply = rollout("install", b);
  assert.notEqual(reply.status, 0);
  assert.match(reply.out, /changes that are not committed/, "a dirty checkout");
  ssh(`rm ${REPO}/untracked.txt; echo "# local" >>${REPO}/README.md`);
  assert.match(rollout("install", b).out, /changes that are not committed/, "a changed tracked file");
  const local = ssh(`git -C ${REPO} checkout -q -- README.md && echo local >${REPO}/local.txt && git -C ${REPO} add local.txt && git -C ${REPO} -c user.name=r -c user.email=r@example.invalid commit -q -m local && git -C ${REPO} rev-parse HEAD`).out.split("\n").find((line) => /^[0-9a-f]{40}$/.test(line.trim()))!.trim();
  ssh(`sudo ln -sfn /opt/tuber/releases/${b} /opt/tuber/live/current`);
  reply = rollout("install", local);
  assert.notEqual(reply.status, 0);
  assert.match(reply.out, /is not on origin\/main/, "a commit that is not on origin/main");
  ssh(`git -C ${REPO} checkout -q ${a}`);
  ssh(`sudo ln -sfn /opt/tuber/releases/${b} /opt/tuber/live/current`);
  assert.match(rollout("install", a).out, /the running release is not/, "a release that is not the commit");
  nothingInstalled();

  // 2. A download that is not the pinned build is refused before anything else is installed.
  live(a);
  reply = rollout("install", a, { input: TOKEN, timeoutMs: 600 * SECOND });
  assert.notEqual(reply.status, 0);
  assert.match(reply.out, new RegExp(`not the pinned build \\(sha256 ${REAL_PIN}\\)`), "a wrong checksum");
  assert.doesNotMatch(ssh("for p in /opt/tuber-claude/claude /etc/tuber-claude/claude-token /var/lib/tuber-build-vm/base.qcow2; do test -e $p && echo \"found $p\"; done; true").out, /found/, "no binary, token or image after a wrong checksum");

  // 3. Install: everything made, and nothing on.
  live(b);
  const install = rollout("install", b, { input: TOKEN, timeoutMs: 1500 * SECOND });
  assert.equal(install.status, 0, install.out.slice(-3000));
  const facts = ssh(`
echo "claude $(sha256sum /opt/tuber-claude/claude | cut -d' ' -f1)"
echo "token $(stat -c '%U %a' /etc/tuber-claude/claude-token)"
echo "tokenok $(sudo cat /etc/tuber-claude/claude-token | grep -c '^${TOKEN_PATTERN}$')"
echo "image $(cat /var/lib/tuber-build-vm/base.commit) $(stat -c '%U %a' /var/lib/tuber-build-vm/base.qcow2)"
echo "kvm $(sudo -u tuber-check sh -c 'id -nG' | tr ' ' ,)"
for s in tuber-claude tuber-build-check tuber-publish; do echo "$s $(systemctl is-enabled $s.socket 2>&1) $(systemctl is-active $s.socket 2>&1)"; done
echo "settings [$(sudo grep -c '^TUBER_BUILD\\|^TUBER_PUBLISH' /etc/tuber/tuber.env || true)]"
echo "overage-file [$(ls /etc/tuber-claude/no-overage 2>&1 | grep -c 'No such')]"
echo "dropin $(grep -c '^IPAddressAllow=' /etc/systemd/system/tuber-claude@.service.d/10-claude-hosts.conf)"
echo "accounts $(id -nu tuber-claude tuber-check tuber-publish | tr '\\n' ' ')"
`).out;
  assert.match(facts, new RegExp(`^claude ${fakeSha}$`, "m"));
  assert.match(facts, /^token root 600$/m);
  assert.match(facts, /^tokenok 1$/m);
  assert.match(facts, new RegExp(`^image ${b} root 644$`, "m"));
  for (const socket of ["tuber-claude", "tuber-build-check", "tuber-publish"]) assert.match(facts, new RegExp(`^${socket} disabled inactive$`, "m"), `${socket}.socket is off after install`);
  assert.match(facts, /^settings \[0\]$/m, "TUBER_BUILD and TUBER_PUBLISH are unset after install");
  assert.match(facts, /^overage-file \[1\]$/m, "no no-overage file after install");
  assert.match(facts, /^dropin 1$/m);
  assert.match(facts, /^accounts tuber-claude tuber-check tuber-publish\s*$/m);

  // 4. Prove, then confirm: the confirmation needs the typed words.
  reply = rollout("confirm", b, { input: "yes" });
  assert.notEqual(reply.status, 0);
  assert.match(reply.out, /no passing proof/, "no confirmation without a proof");
  reply = prove(b);
  assert.equal(reply.status, 0, reply.out.slice(-3000));
  assert.match(reply.out, /ok\s+offline check of a skill: \d+s, \d+ passed, 0 failed, \d+ skipped, image [0-9a-f]{12}/);
  assert.match(reply.out, /ok\s+network probe/);
  assert.match(reply.out, /ok\s+launcher refuses without a confirmation: answered stop overage/);
  const proof = JSON.parse(ssh("cat /var/lib/tuber-rollout/proof.json").out) as { ok: boolean; commit: string; expiresAt: number; at: number };
  assert.equal(proof.ok, true);
  assert.equal(proof.commit, b);
  assert.equal(proof.expiresAt - proof.at, 24 * 3600 * 1000);
  reply = rollout("on", b);
  assert.match(reply.out, /not confirmed off/, "no `on` before the confirmation");
  reply = rollout("confirm", b, { input: "yes" });
  assert.notEqual(reply.status, 0);
  assert.equal(ssh("ls /etc/tuber-claude/no-overage 2>&1 | grep -c 'No such'").out.trim(), "1", "a wrong answer writes nothing");
  reply = rollout("confirm", b, { input: "usage credits are off" });
  assert.equal(reply.status, 0, reply.out);
  const mark = ssh("cat /etc/tuber-claude/no-overage; stat -c '%U %a' /etc/tuber-claude/no-overage").out.trim().split("\n");
  const [version, digest, confirmed, until] = mark[0]!.split(" ");
  assert.equal(version, "2.1.351");
  assert.match(digest!, /^[0-9a-f]{64}$/);
  assert.equal(Number(until) - Number(confirmed), 30 * 24 * 3600 * 1000, "the confirmation lasts 30 days");
  assert.equal(mark[1], "root 644");

  // 5. A proof that has expired stops `on`; a new proof allows it.
  ssh(`sudo /opt/tuber/node/bin/node -e 'const f="/var/lib/tuber-rollout/proof.json",p=JSON.parse(require("fs").readFileSync(f));p.expiresAt=Date.now()-1000;require("fs").writeFileSync(f,JSON.stringify(p))'`);
  reply = rollout("on", b);
  assert.notEqual(reply.status, 0);
  assert.match(reply.out, /has expired; run prove again/, "an expired proof");
  assert.doesNotMatch(ssh("sudo cat /etc/tuber/tuber.env").out, /TUBER_BUILD/, "an expired proof leaves the route off");
  reply = prove(b);
  assert.equal(reply.status, 0, reply.out.slice(-3000));
  reply = rollout("on", b);
  assert.equal(reply.status, 0, reply.out);
  const on = ssh(`
sudo cat /etc/tuber/tuber.env
for s in tuber-claude tuber-build-check tuber-publish; do echo "$s $(systemctl is-active $s.socket 2>&1)"; done`).out;
  assert.match(on, /^TUBER_BUILD=on$/m);
  assert.match(on, new RegExp(`^TUBER_BUILD_BASE=${b}$`, "m"));
  assert.doesNotMatch(on, /TUBER_PUBLISH/);
  assert.match(on, /^tuber-claude active$/m);
  assert.match(on, /^tuber-build-check active$/m);
  assert.match(on, /^tuber-publish inactive$/m, "publication stays off");

  // 6. The launcher, in its real unit: a reply showing paid use off is an answer; one saying it is allowed stops the call.
  assert.deepEqual(asked("proven"), { ok: true, output: { slug: "x", files: [] } });
  assert.equal(asked("allowed").stop, "overage");
  assert.equal(asked("none").ok, true, "a reply with neither field, in the first 24 hours");
  const days = (n: number): string => `sudo /opt/tuber/node/bin/node -e 'const f="/etc/tuber-claude/no-overage",p=require("fs").readFileSync(f,"utf8").trim().split(" ");const d=${n}*86400000;p[2]=String(Number(p[2])-d);p[3]=String(Number(p[3])-d);require("fs").writeFileSync(f,p.join(" ")+"\\n")'`;
  ssh(days(5));
  assert.equal(asked("proven").ok, true, "day 5: a reply showing paid use off still counts");
  assert.equal(asked("none").stop, "overage", "day 5: a reply without the fields is unproven, and only the first 24 hours stand");
  ssh(days(26));
  assert.equal(asked("proven").ok, false, "past 30 days nothing is trusted");

  // 7. Off removes the settings and closes every socket.
  reply = rollout("off", "");
  assert.equal(reply.status, 0, reply.out);
  const off = ssh(`sudo cat /etc/tuber/tuber.env; for s in tuber-claude tuber-build-check tuber-publish; do echo "$s $(systemctl is-enabled $s.socket 2>&1) $(systemctl is-active $s.socket 2>&1)"; done`).out;
  assert.doesNotMatch(off, /TUBER_BUILD|TUBER_PUBLISH/);
  for (const socket of ["tuber-claude", "tuber-build-check", "tuber-publish"]) assert.match(off, new RegExp(`^${socket} disabled inactive$`, "m"));
  assert.equal(ssh(`sudo -u tuber test -S /run/tuber-claude.sock; echo $?`).out.trim(), "1", "the launcher's socket is gone");

  // 8. Undo removes what install made; the log stays; a reinstall works and proves again.
  reply = rollout("undo --yes", "");
  assert.equal(reply.status, 0, reply.out);
  const gone = ssh(`
for p in /opt/tuber-claude /etc/tuber-claude /var/lib/tuber-claude /var/lib/tuber-build-vm /var/lib/tuber-publish /etc/systemd/system/tuber-claude@.service /etc/systemd/system/tuber-claude@.service.d /etc/systemd/system/tuber-build-check@.service /etc/systemd/system/tuber-publish@.service /etc/systemd/system/tuber-claude-hosts.timer /var/lib/tuber-rollout/proof.json; do test -e $p && echo "left $p"; done
for u in tuber-claude tuber-check tuber-publish; do id $u >/dev/null 2>&1 && echo "left account $u"; done
test -s /var/lib/tuber-rollout/log && echo "log kept"
true`).out;
  assert.doesNotMatch(gone, /left /, gone);
  assert.match(gone, /log kept/);
  const again = rollout("install", b, { input: TOKEN, timeoutMs: 1500 * SECOND });
  assert.equal(again.status, 0, again.out.slice(-3000));
  const reproved = prove(b);
  assert.match(reproved.out, /Proved\./, "the reinstalled route proves again");
  assert.equal(ssh("sudo grep -c '^TUBER_BUILD\\|^TUBER_PUBLISH' /etc/tuber/tuber.env || true").out.trim(), "0", "a reinstall leaves the route off");

  // The token is in no output, and in no file the crew can read.
  assert.equal(seen.some((text) => text.includes(TOKEN)), false, "the token appeared in a command's output");
  const files = ssh(`sudo grep -rl '${TOKEN_PATTERN}' /var/lib/tuber-rollout /var/log 2>/dev/null | head; true`).out.trim();
  assert.equal(files, "", `the token is in ${files}`);
  console.log("rollout: install, a wrong checksum, wrong commits, an expired proof, off, undo and a reinstall all behave on the disposable VM");
}

main();
