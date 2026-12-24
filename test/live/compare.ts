// What the topic-only proof compares: the one question's source lines and search cost against the one saved routine. Free to run on any question
// and routine, so test/topic-compare.test.ts shows it accepts a correct answer and rejects a wrong name or cost before the paid run spends anything.
import { SEARCH_PAGES } from "../../src/briefings/readers.js";
import type { SourceDef } from "../../src/briefings/types.js";

const shown = (label: string) => label.replace(/^(?:arXiv|Search): /, "");
const isArxiv = (source: SourceDef) => source.kind === "feed" && source.url.startsWith("https://export.arxiv.org/");
const GROUPS: [string, (source: SourceDef) => boolean][] = [
  ["Projects", (source) => source.kind === "github-releases"],
  ["Advisories", (source) => source.kind === "ghsa"],
  ["Feeds and pages", (source) => !["github-releases", "ghsa", "search"].includes(source.kind) && !isArxiv(source)],
  ["arXiv", isArxiv],
  ["Searches", (source) => source.kind === "search"],
];
// The line that says what the saved searches cost a run; it also starts with "Searches:" but is not a list of sources.
const COST = /^Searches: Its \d+ saved search(?:es)? spends? /;

export function compareQuestion(question: string, saved: SourceDef[]): string[] {
  const problems: string[] = [];
  const lines = question.split("\n");
  const expected = GROUPS.flatMap(([heading, has]) => {
    const names = saved.filter(has).map((source) => shown(source.label));
    return names.length ? [`${heading}: ${names.join(", ")}`] : [];
  });
  const displayed = lines.filter((line) => GROUPS.some(([heading]) => line.startsWith(`${heading}: `)) && !COST.test(line));
  if (JSON.stringify(displayed) !== JSON.stringify(expected)) problems.push(`the question lists ${JSON.stringify(displayed)} but the routine saved ${JSON.stringify(expected)}`);
  const searches = saved.filter((source) => source.kind === "search").length;
  const costs = lines.filter((line) => COST.test(line));
  const cost = searches ? [`Searches: Its ${searches} saved search${searches === 1 ? "" : "es"} spend${searches === 1 ? "s" : ""} ${searches} of the routines' searches and open${searches === 1 ? "s" : ""} up to ${searches * SEARCH_PAGES} public pages.`] : [];
  if (JSON.stringify(costs) !== JSON.stringify(cost)) problems.push(`the question's search cost is ${JSON.stringify(costs)} but ${searches} searches were saved`);
  if (!lines.some((line) => line.endsWith(`, ${saved.length} source${saved.length === 1 ? "" : "s"}.`))) problems.push(`the question does not say it reads ${saved.length} sources`);
  return problems;
}
