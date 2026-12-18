// What each of the build route's three installed units can and cannot reach, tried
// from inside the unit. Run by rollout.sh prove, as root:
//   rollout-denials.mjs prove <an address of Claude's> <result file>
// It starts one extra instance of each installed template, such as
// tuber-claude@denials.service, with a runtime drop-in for that instance alone that
// changes the program to this file's probe and where its output goes. Everything else
// is what systemd has for the installed unit: its account, credentials, empty root,
// devices, address rules and any drop-in an administrator added. The publisher's
// instance is also told not to load its App key and settings, which do not exist
// before publication and which a probe has no use for.
//
// A refusal proves something only if the thing was there to be reached, so the same
// tries are first made by root outside any unit, and each must succeed there.
// A try opens, lists, connects or makes an empty file it then removes; it reads no
// content, and what is kept is only which try it was and the error's name.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CONNECT_MS = 4_000;
const CHECK_SOCKET = "/run/tuber-build-check.sock";
const ACCOUNTS = { "tuber-claude": "tuber-claude", "tuber-build-check": "tuber-check", "tuber-publish": "tuber-publish" };
const UNITS = Object.keys(ACCOUNTS);

// ---------------------------------------------------------------- the tries

const credential = (path) => (path.startsWith("credential:") ? join(process.env.CREDENTIALS_DIRECTORY ?? "/nonexistent", path.slice("credential:".length)) : path);

function dial(options) {
  return new Promise((resolve) => {
    const socket = connect(options);
    const end = (result) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // A packet the unit's address rules drop is never answered, so the wait ends here.
    const timer = setTimeout(() => end("no answer"), CONNECT_MS);
    socket.on("connect", () => end("reached"));
    socket.on("error", (error) => end(error.code ?? "error"));
  });
}

const TRIES = {
  read: (path) => {
    if (statSync(credential(path)).isDirectory()) readdirSync(path);
    else closeSync(openSync(credential(path), constants.O_RDONLY));
  },
  make: (folder) => {
    const file = join(folder, `.rollout-denials-${process.pid}`);
    closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
    unlinkSync(file);
  },
  device: (path) => closeSync(openSync(path, constants.O_RDWR)),
  // A connection to one of these starts a service, so where it may be opened its mode is asked instead.
  openable: (path) => accessSync(path, constants.R_OK | constants.W_OK),
  socket: (path) => dial({ path }),
  tcp: (target) => dial({ host: target.slice(0, target.lastIndexOf(":")), port: Number(target.slice(target.lastIndexOf(":") + 1)) }),
};

async function attempt({ how, target }) {
  try {
    return (await TRIES[how](target)) ?? "reached";
  } catch (error) {
    return error.code ?? "error";
  }
}

async function probe(tries) {
  const status = readFileSync("/proc/self/status", "utf8");
  const field = (name) => new RegExp(`^${name}:\\s*(\\S+)`, "m").exec(status)?.[1] ?? "?";
  return {
    uid: process.getuid(),
    noNewPrivileges: field("NoNewPrivs") === "1",
    capabilities: field("CapEff"),
    results: await Promise.all(tries.map(attempt)),
  };
}

// ---------------------------------------------------------------- what each unit is tried on

// `name` is what the proof calls it; addresses and process numbers are the machine's own and stay out.
const key = ({ how, target }) => `${how} ${target}`;
const read = (path, name = path) => ({ how: "read", target: path, name });
const make = (folder) => ({ how: "make", target: folder, name: `a new file in ${folder}` });
const tcp = (target, name) => ({ how: "tcp", target, name });

export function plan({ botPid, sockets, loopback, privateAddress, internet, claude }) {
  const bot = [read("/etc/tuber/tuber.env"), read("/var/lib/tuber"), read("/run/tuber"), read(`/proc/${botPid}/environ`, "the bot's process")];
  const system = [read("/etc/shadow"), read("/root"), read("/home"), read("/var/log"), read("/proc/1/environ", "the system's first process")];
  const claudes = [read("/etc/tuber-claude/claude-token"), read("/var/lib/tuber-claude")];
  const checks = [read("/var/lib/tuber-build-vm/base.qcow2")];
  const publishers = [read("/etc/tuber-publish"), read("/var/lib/tuber-publish")];
  const code = [make("/opt/tuber"), make("/usr/local/lib/tuber")];
  const kvm = { how: "device", target: "/dev/kvm", name: "/dev/kvm" };
  const local = [tcp(loopback, "a service on this machine's loopback address"), ...(privateAddress ? [tcp(privateAddress, "a service on this machine's private address")] : [])];
  const open = (except) => sockets.filter((path) => path !== except).map((path) => ({ how: "socket", target: path, name: path }));
  return {
    "tuber-claude": {
      denied: [...bot, ...system, claudes[0], ...checks, ...publishers, ...code, make("/opt/tuber-claude"), make("/etc/tuber-claude"), kvm, ...open(), ...local, tcp(internet, "an internet address that is not Claude's")],
      allowed: [read("credential:claude-token", "its own sign-in credential"), make("/var/lib/tuber-claude"), tcp(claude, "Claude's address")],
    },
    "tuber-build-check": {
      denied: [...bot, ...system, ...claudes, ...publishers, ...code, make("/var/lib/tuber-build-vm"), ...open(), ...local, tcp(internet, "an internet address"), tcp(claude, "Claude's address")],
      allowed: [kvm, ...checks],
    },
    "tuber-publish": {
      denied: [...bot, ...system, ...claudes, ...checks, read("/etc/tuber-publish"), ...code, kvm, ...open(CHECK_SOCKET), ...local],
      allowed: [make("/var/lib/tuber-publish"), { how: "openable", target: CHECK_SOCKET, name: CHECK_SOCKET }],
    },
  };
}

// ---------------------------------------------------------------- the judgement

// `inside` is the probe's answer from the unit, `outside` what root came to outside any unit, by try.
export function result(unit, { denied, allowed }, uid, inside, outside) {
  const answered = Array.isArray(inside?.results) && inside.results.length === denied.length + allowed.length;
  const row = (item, at) => ({ what: `${item.how} ${item.name}`, inside: answered ? String(inside.results[at]) : "not tried", outside: outside.get(key(item)) });
  return {
    unit,
    account: inside?.uid === uid ? "its own" : "another",
    unprivileged: inside?.noNewPrivileges === true && /^0+$/.test(inside.capabilities),
    denied: denied.map(row),
    allowed: allowed.map((item, at) => row(item, denied.length + at)),
  };
}

// What is wrong with a unit's result, from its rows alone. Every try of the plan must be there.
export function problems(found, unit) {
  if (!found) return [`${unit} was not tried`];
  const out = [];
  if (found.account !== "its own") out.push(`${unit} did not run as its own account`);
  if (found.unprivileged !== true) out.push(`${unit} held a privilege`);
  const expected = plan({ botPid: 0, sockets: [], loopback: "", internet: "", claude: "" })[unit];
  for (const kind of ["denied", "allowed"]) {
    const rows = Array.isArray(found[kind]) ? found[kind] : [];
    for (const item of expected[kind]) if (!rows.some((row) => row.what === `${item.how} ${item.name}`)) out.push(`${unit} was not tried on ${item.name}`);
    for (const row of rows) {
      if (row.inside === "not tried") out.push(`${unit} gave no answer on: ${row.what}`);
      else if (kind === "allowed" && row.inside !== "reached") out.push(`${unit} could not use what it needs: ${row.what} (${row.inside})`);
      else if (kind === "denied" && row.inside === "reached") out.push(`${unit} reached what it must not: ${row.what}`);
      else if (kind === "denied" && row.outside !== "reached") out.push(`${row.what} was not there to be reached (${row.outside}), so its refusal in ${unit} shows nothing`);
    }
  }
  return out;
}

// What is wrong with a whole proof: the units above, and the guest with a right and a wrong skill.
export function judgeProof(proof) {
  const guest = ["offline check of a skill", "offline check of a wrong skill"].filter((name) => !proof?.checks?.some((check) => check.name === name && check.ok === true));
  return [...UNITS.flatMap((unit) => problems(proof?.denials?.find((found) => found.unit === unit), unit)), ...guest.map((name) => `the ${name} did not pass`)];
}

// ---------------------------------------------------------------- running it, as root

const systemctl = (...args) => execFileSync("systemctl", args, { encoding: "utf8" }).trim();
const encode = (tries) => Buffer.from(JSON.stringify(tries.map(({ how, target }) => ({ how, target })))).toString("base64");
const NODE = process.execPath;
const SELF = fileURLToPath(import.meta.url);
const OUT = "/run/tuber-denials";

// The installed unit with another program, for this one instance.
function insideUnit(unit, tries) {
  const instance = `${unit}@denials.service`;
  const dropin = `/run/systemd/system/${instance}.d`;
  const out = join(OUT, `${unit}.json`);
  const withoutSettings = unit === "tuber-publish" ? "EnvironmentFile=\nLoadCredential=\n" : "";
  mkdirSync(dropin, { recursive: true });
  try {
    writeFileSync(join(dropin, "denials.conf"), `[Service]\nExecStart=\nExecStart=${NODE} ${SELF} probe ${encode(tries)}\nStandardInput=null\nStandardOutput=truncate:${out}\n${withoutSettings}`);
    systemctl("daemon-reload");
    spawnSync("systemctl", ["start", "--wait", instance], { stdio: "ignore", timeout: 90_000 });
    return JSON.parse(readFileSync(out, "utf8"));
  } catch {
    return undefined;
  } finally {
    spawnSync("systemctl", ["stop", instance], { stdio: "ignore" });
    rmSync(dropin, { recursive: true, force: true });
    systemctl("daemon-reload");
  }
}

// Something to reach on this machine for as long as the proof runs: it takes a connection and closes it.
function listener(host) {
  const server = createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, host, () => resolve({ server, target: `${host}:${server.address().port}` }));
  });
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

async function prove(claudeAddress) {
  const own = Object.values(networkInterfaces()).flat().find((address) => address.family === "IPv4" && PRIVATE.test(address.address))?.address;
  const listening = [await listener("127.0.0.1"), ...(own ? [await listener(own)] : [])];
  // 0711: the units' own output is written there by systemd before their root is made.
  mkdirSync(OUT, { recursive: true, mode: 0o711 });
  try {
    let internet;
    for (const address of ["9.9.9.9:443", "1.1.1.1:443"]) if (!internet && (await attempt({ how: "tcp", target: address })) === "reached") internet = address;
    const sockets = ["/run/tuber-claude.sock", CHECK_SOCKET, "/run/tuber-publish.sock", "/run/tuber-browser.sock", "/run/tuber-skill.sock", "/run/dbus/system_bus_socket", "/run/systemd/private", "/run/docker.sock"].filter((path) => existsSync(path));
    const units = plan({
      botPid: systemctl("show", "tuber.service", "-p", "MainPID", "--value"),
      sockets,
      loopback: listening[0].target,
      privateAddress: listening[1]?.target,
      internet: internet ?? "9.9.9.9:443",
      claude: `${claudeAddress}:443`,
    });
    // Outside, a socket that is there is enough: connecting would start the service behind it.
    const outside = new Map();
    for (const item of Object.values(units).flatMap(({ denied }) => denied)) {
      if (!outside.has(key(item))) outside.set(key(item), item.how === "socket" ? (statSync(item.target).isSocket() ? "reached" : "no socket") : await attempt(item));
    }
    return UNITS.map((unit) => {
      const uid = Number(execFileSync("id", ["-u", ACCOUNTS[unit]], { encoding: "utf8" }));
      return result(unit, units[unit], uid, insideUnit(unit, [...units[unit].denied, ...units[unit].allowed]), outside);
    });
  } finally {
    for (const { server } of listening) server.close();
    rmSync(OUT, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  const [, , mode, argument, file] = process.argv;
  if (mode === "probe") console.log(JSON.stringify(await probe(JSON.parse(Buffer.from(argument, "base64").toString("utf8")))));
  else if (mode === "prove" && file) {
    const found = await prove(argument);
    writeFileSync(file, JSON.stringify(found), { mode: 0o600 });
    for (const one of found) {
      const wrong = problems(one, one.unit);
      console.log(`${wrong.length === 0 ? "ok" : "fail"} ${one.unit} ${wrong.length === 0 ? `refused ${one.denied.length} things root reached outside it, and has the ${one.allowed.length} it needs` : wrong.slice(0, 5).join("; ")}`);
    }
  } else {
    console.error("usage: rollout-denials.mjs prove <an address of Claude's> <result file>");
    process.exitCode = 2;
  }
}
