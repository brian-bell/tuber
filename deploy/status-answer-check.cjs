// Reads what the status reader said to setup's one question on stdin and prints
// "ok" or the reasons it is not a whole answer. Run by setup.sh as root, so it
// reads nothing but its input.
const JOBS = ["newsletters", "videos", "repairs", "briefings", "updater"];
const lines = require("node:fs").readFileSync(0, "utf8").split("\n").filter(Boolean);
const reply = lines
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return {};
    }
  })
  .find((message) => message.id === 2);
const fail = (reason) => {
  console.log(reason);
  process.exit(0);
};
if (!reply || reply.error || reply.result?.isError) fail("no answer to the question");
let answer;
try {
  answer = JSON.parse(reply.result.content[0].text);
} catch {
  fail("the answer is not readable");
}
if (!Array.isArray(answer?.jobs)) fail("the answer has no jobs");
const bad = [];
if (answer.statusDirectory !== "ok") bad.push("it cannot read the status folder");
// Every job is named once; an answer that leaves one out says nothing about it.
for (const name of JOBS) {
  const found = answer.jobs.filter((job) => job?.name === name);
  if (found.length !== 1) bad.push(`the answer does not hold ${name} once`);
}
for (const job of answer.jobs) {
  if (job?.systemd !== "ok" || !job.timer?.loaded) bad.push(`systemd does not know ${job?.name}`);
  if (job?.record === "unreadable") bad.push(`the ${job.name} record is not whole`);
}
if (!answer.jobs.find((job) => job?.name === "updater")?.release) bad.push("it does not know the release");
console.log(bad.length ? bad.join("; ") : "ok");
