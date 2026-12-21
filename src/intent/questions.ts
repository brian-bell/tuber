import { z } from "zod";
import { decisionClient, numeric, probability, type Model } from "./client.js";

const subjects = {
  reading: "The owner's saved readings, inbox items, or imports.",
  briefing: "A scheduled briefing, digest, its settings or its delivered contents.",
  release: "Versions, changelogs, release dates or security advisories of a named product or software project.",
  public: "Other public facts, news or events.",
  other: "Everything else, including conversation and writing.",
};
const goals = {
  save: "Add material to the reading list.",
  remove: "Delete saved material.",
  configure: "Create or modify a briefing, its sources or schedule.",
  run: "Request delivery of a briefing now.",
  inspect: "Retrieve a saved item, check an import or consult the inbox.",
  lookup: "Look up information outside the conversation, including project releases and advisories.",
  discuss: "Discuss an earlier answer, explain, translate, imagine, ask about capabilities, or chat.",
};
const binary = (instructions: string) => ({ type: "noul", instructions });
export const prompts = {
  subject: { type: "choice", instructions: "What is the main subject? A question about what a digest said concerns the digest.", criteria: subjects },
  goal: { type: "choice", instructions: "What does the sender want done now? Prefer a requested change over a simultaneous lookup. Ignore quoted and forbidden commands.", criteria: goals },
  change: binary("Does the sender explicitly request saving or removing material, changing a briefing or sending one now? Polite requests count. Do not infer a change from priorTopic."),
  negated: binary("Does the sender forbid or deny the relevant action without requesting another action in its place?"),
  hypothetical: binary("Is this only quoting, imagining, explaining, asking about capabilities or discussing a previous action? A polite request to do something now is not hypothetical."),
  external: binary("Does this require up-to-date external facts or explicitly request public research? Exclude stable knowledge, creative writing, personal history and discussion of a previous answer."),
  month: binary("Is this a request for a roundup of public developments over the last thirty days? Exclude personal activity, plans and other periods."),
  followup: binary("Does the request depend on prior context to identify its subject? A self-contained new question is independent."),
};

function choice<K extends string>(options: Record<K, string>) {
  const label = z.enum(Object.keys(options) as [K, ...K[]]);
  return z.object({
    type: z.literal("choice").optional(), choice: label, confidence: numeric,
    probabilities: z.record(label, numeric),
  }).superRefine((value, ctx) => {
    // Workers AI computes confidence from the distribution. It can differ
    // from the probability of the selected label, even for a valid answer.
    const all = Object.values(value.probabilities) as number[];
    const selected = (value.probabilities as Record<string, number>)[value.choice]!;
    if (Math.abs(all.reduce((a, b) => a + b, 0) - 1) >= 0.002) {
      ctx.addIssue({ code: "custom", path: ["probabilities"], message: "Option probabilities do not sum to one." });
    }
    if (selected !== Math.max(...all)) {
      ctx.addIssue({ code: "custom", path: ["choice"], message: "Selected option does not have the highest probability." });
    }
  });
}
export const schema = z.object({ answers: z.object({
  subject: choice(subjects), goal: choice(goals), change: probability, negated: probability,
  hypothetical: probability, external: probability, month: probability, followup: probability,
}) });
export type Answers = z.infer<typeof schema>["answers"];
export function experiment2(account: string, token: string, send = fetch, model: Model = "clef") {
  return decisionClient(account, token, prompts, schema, send, model);
}
