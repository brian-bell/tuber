import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { life, library, typed, T0, MIN } from "./question-life.js";

// One life of the bot that kills itself with SIGKILL at a named boundary of a yes, so the test can open what a real crash leaves.
// Run by test/questions.test.ts as a child process over a disposable state folder.
const spec = JSON.parse(process.argv[2]!) as { dir: string; at: "delete-effect" | "change-effect" | "run-start" | "source-read" | { label: string; when: "before" | "after" }; run: boolean; source?: boolean };
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  // The signal is taken by another thread of the process; this one must not run another statement, or a later write could land before it arrives.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  throw new Error("unreachable");
};
const feed = { id: "f", label: "Feed", kind: "feed" as const, url: "https://feeds.example.org/rust.xml", official: true };
const l = library();
const log = (line: string) => appendFileSync(join(spec.dir, "effects.log"), `${line}\n`);
if (spec.at === "delete-effect") {
  l.deleteReading = async (id) => {
    log(`delete ${id}`);
    die();
  };
}
await life(spec.dir, l, {
  at: T0 + MIN,
  firstMessage: 200,
  updates: typed("yes"),
  ...(spec.at === "source-read" ? { onFetch: () => { log("source read"); die(); } } : {}),
  ...(spec.at === "run-start" ? { onRun: () => { log("run started"); die(); } } : {}),
  ...(spec.run ? { seed: (store) => store.saveBriefing({ ...store.briefings().find((def) => def.name === "rust")!, sources: spec.source ? [feed] : [] }) } : {}),
  breakStore: (store) => {
    if (spec.at === "change-effect") {
      const save = store.saveBriefing.bind(store);
      store.saveBriefing = (def) => {
        save(def);
        log("change saved");
        die();
      };
    } else if (typeof spec.at === "object") {
      const mark = store.markEffect.bind(store);
      const { label, when } = spec.at;
      store.markEffect = (bot, update, what) => {
        if (what !== label) return mark(bot, update, what);
        if (when === "before") die();
        mark(bot, update, what);
        die();
      };
    }
  },
});
