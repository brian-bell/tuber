# Intent routing evaluation

## Comparing intent recognition with Clef Flash

Run `npm run experiment:clef` for the offline baseline. It scores four routing
functions on the model checks' route examples and a separate set of hand-labelled
contrasts in [test/clef.ts](../test/clef.ts). It uses no Telegram history, runs no
tools and leaves the bot and model qualification checks unchanged.

For a live comparison, set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`
in the shell running the experiment. Use a token for Workers AI inference.
Use `npm run experiment:clef -- --probe` to check the connection and response
format with one billable request. It prints the four probabilities and latency.
Run `npm run experiment:clef -- --live`. This sends one billable request per
example (currently 90) to [Clef Flash on Workers AI](https://developers.cloudflare.com/workers-ai/models/clef-flash/).
Only the synthetic message, briefing names, reply flag, prior topic and fixed
questions go to the model. A failed request stops the run.

To keep every probability, prediction from the rules, label and request time,
run `npm run --silent experiment:clef -- --live --json > clef-results.json`.
Compare the same revision of the cases and prompts across runs. The checked-in
[Clef](../clef-results.json), [Clef 2](../clef2-results.json),
[Jev](../jev-results.json), [Jev 2](../jev2-results.json) and
[offline evaluation](../intent-eval.json) reports record prior synthetic runs
with 72 development examples. The current fixtures have 90. The offline
evaluator requires results for its exact fixtures and rejects the checked-in
Jev 2 report as incomplete. Use a fresh report for the current fixtures, or
run the evaluator at the historical revision `ca9e96d` with the archived report.

Each question is scored only where labelled. A request may try tools first
(`operational`) and still need a public lookup (`research`) if no tool answers.
`last30` measures requests for a 30-day roundup. Review false positives for
explicit action requests (`acts`) alongside missed requests at thresholds of
0.50, 0.90 and 0.98. Other scores use 0.50. These are exploratory thresholds.
The policy examples reflect existing rules, so inspect the additional contrasts
separately using the JSON group's name. These scores measure individual routing
decisions. They cannot establish that a tool call is safe or that the final
answer would be correct.

## Clef Flash experiment 2

Run `npm run experiment:clef2` to score the existing rules offline. With the
same Cloudflare environment variables as above, use these commands for a
single request and a full comparison, respectively.

```sh
npm run experiment:clef2 -- --probe
npm run --silent experiment:clef2 -- --live --json > clef2-results.json
```

The current full run sends 330 billable requests, one per synthetic example.
To tune the prompts first, add `--split development` before the redirect
and save to a separate file. This uses the same development examples as
experiment 1.
Reserve `--split holdout` for evaluating the frozen prompts and rules on
240 additional examples. These are 60 templates with four variations each.
Treat repeated mistakes within one template as related.

[Experiment 2](../test/clef2.ts) asks about subject and goal, plus six yes/no
questions covering changes, negation, hypothetical language, outside facts,
30-day roundups and follow-ups. Code uses the selected choices and a 0.5
threshold on the binary answers. An explicit change also selects the tool
route. Negated and hypothetical requests suppress the action prediction.
The experiment never invokes tools or changes bot permissions.

Without `--json`, the runner prints tables and misclassified examples.
In JSON, `sets.development` and `sets.holdout` each have their own scores,
latency and rows. Error indexes start at zero within that set. Each live row
includes the input, labels, rules, model answers and derived decisions.
Only labelled decisions count toward a score. A failed request stops the run.

## Comparing TypeSafe Jev with Clef Flash

The Jev commands use [TypeSafe Jev 1.14.0](https://developers.cloudflare.com/ai/models/typesafe/jev-1.14.0/)
through Cloudflare's unified API. Use the same `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` as for Clef. Cloudflare's [REST API documentation](https://developers.cloudflare.com/ai-gateway/usage/rest-api/)
lists Workers AI Read for access and Unified Billing for third-party models.
Live runs send synthetic inputs to TypeSafe via Cloudflare. There is no fallback.

Run `npm run experiment:jev` or `npm run experiment:jev2` for the offline rules.
To check each response format with one billable request, run

```sh
npm run experiment:jev -- --probe
npm run experiment:jev2 -- --probe
```

With the current fixtures, the two full comparisons make 90 and 330
billable requests respectively.
Use `--silent` to keep npm's command banner out of each JSON file.

```sh
npm run --silent experiment:jev -- --live --json > jev-results.json
npm run --silent experiment:jev2 -- --live --json > jev2-results.json
```

Jev 2 live runs space requests at least 334 ms apart across both sets
(up to 180 starts per minute for one process). Run one copy at a time.
On HTTP 429 the runner retries up to three times after 15, 30 and 60 seconds,
waiting longer if requested by `Retry-After`. If the requested wait exceeds
five minutes, the runner stops. Other failures stop immediately.

Each validated response and its request latency are saved in the local
`jev2-checkpoint.sqlite` file. Run the same command again to resume.
Matching model, prompts and input reuse the saved response even after a
completed run. To get a fresh measurement, move the checkpoint aside first.
Probes always send one request and leave the checkpoint alone. The JSON report
includes saved, resumed and retry counts. Latencies exclude pacing and retries.

Both commands share the corresponding Clef experiment's inputs, questions,
thresholds and scoring. Experiment 2 accepts the same `--split development`
and `--split holdout` flags. Its predictions are under `row.jev` and its
model scores are labelled `jev`. Compare the same split and question across
models. The holdout has already been inspected during the Clef evaluation.

## Improving intent decisions offline

Run `npm run eval:intent` from the repository with a full `jev2-results.json`
for the active fixtures. Use `--results <file>` for another path. The evaluator
checks the model, prompts, inputs and labels against the current fixtures. It
recomputes the rules and Jev decisions from the saved answers without a token,
network request or bot change. It tunes TypeScript decisions only. A change to
the prompts requires a new Jev 2 run.

```sh
npm run --silent eval:intent -- --check --json > intent-eval.json
npm run eval:intent -- --start intent-eval.json --frozen --check
```

The search starts at the original experiment 2 policy, or at the policy in
`--start`. It tries changing one setting at a time and keeps the largest
strict decrease in mean error rate across labelled decisions. It stops when
no single change improves that score. It tries thresholds in steps of 0.1
from 0.1 to 0.9, caps the negation and hypothetical cutoffs at 0.5, and
rejects any step that introduces an action false positive in training.
Two switches control whether a month request must mention 30 days and takes
priority, and whether inspection applies only to reading items.
`--frozen` evaluates the starting policy with no search.

The development cases and explicitly designated training labels drive
the search. The 240 holdout examples remain separate, though they have been
inspected during development. Use fresh validation labels before drawing
conclusions about performance on real messages. Errors refer to the set,
zero-based row, group, decision and false-positive or false-negative result.
A single message can contribute multiple errors. `--check` exits nonzero
for a new action false positive or an increased error count on any decision
in any evaluated set versus the built-in shadow policy. No command here
automatically activates a candidate.

## Optional Jev shadow observations

Shadow mode is off by default and unavailable in a paid trial. Enabling it
authorizes an additional billable request to TypeSafe through Cloudflare for
eligible messages, regardless of which company's model handles the chat. The bot
sends the current owner's text, whether it is a reply, and the fixed questions.
It supplies no previous topic, briefing names or chat history. Follow-ups may
therefore differ from the synthetic experiment. The privacy filters cannot
recognize every kind of personal information.

To opt in, set `TUBER_JEV_SHADOW=on`, `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` in the bot process environment and restart the bot.
On an installed host the owner can use the private `/etc/tuber/tuber.env`
file. Keep the token out of commands and logs. To turn this off, remove
`TUBER_JEV_SHADOW` and restart. No change to the active model is needed.

Only an answered free-text request typed in the owner's private chat is
eligible. The observer skips fixed commands, confirmations, captions,
forwards, inline bots, hidden links, multiline text, messages over 500
characters, registered secrets and matches for the web privacy filters.
It runs after reply delivery, with one request at a time, a five-second
timeout, no retries and no queue. Busy observations are skipped. Resetting
the conversation, switching companies or stopping the bot cancels pending
work. The observer never grants tools, executes an action or sends a reply.

The default shadow policy requires an explicit 30-day window and prioritizes
it. To shadow a reviewed candidate instead, copy the single-line output of
`node -p 'JSON.stringify(require("./intent-eval.json").policy)'` into
`TUBER_JEV_SHADOW_POLICY` as a single-quoted JSON value in the bot's private
environment file and restart. Invalid settings disable the observer.

## Reviewing disagreements

The service journal stores update numbers, route and action comparisons,
fixed categories, numeric signals, timing and version identifiers under
`tuber_shadow`. It omits the owner's text, replies and provider error bodies.
Treat this metadata as private. Export only these lines from one bot.

```sh
umask 077
journalctl -u tuber -o cat --no-pager --grep '^tuber_shadow ' > shadow.log
npm run eval:intent -- --shadow shadow.log
```

An observed difference can reflect a disabled feature, a tool declining
the request or missing context. Check the original exchange before assigning
labels. An update number identifies a receipt in the service journal.
Omit uncertain labels. Do not put message text in the labels file.
For example, a local `intent-labels.json` could contain

```json
[
  { "update": 101, "expected": { "operational": true, "acts": false } },
  { "update": 104, "split": "train", "expected": { "last30": true, "acts": false } }
]
```

Labels default to validation. Only `"split": "train"` enters the optimizer.
Unlabelled events count toward disagreement totals only. Keep the prior
report for comparison and save the next iteration separately.

```sh
npm run --silent eval:intent -- --start intent-eval.json --shadow shadow.log --labels intent-labels.json --check --json > intent-next.json
```
