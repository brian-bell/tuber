// Takes the newsletters out of the Gmail inbox and into reading-lite's inbox.
// A message is archived only once its full text is staged or already saved.
import { cutOff, mailHeaders, mailMarkdown, webAddress, type MailHeaders } from "./email.js";
import type { Mailbox } from "./gmail.js";
import { GoogleError } from "./google.js";
import { markdownLink, publicReadingUrl } from "./importer.js";
import type { Ledger } from "./ledger.js";
import { errorText, log } from "./log.js";
import { classify, senders, type Verdict } from "./newsletters.js";
import { ReadingLiteError } from "./readinglite.js";
import { diagnostic, Tally, type SweepResult } from "./record.js";
import { stageEmail, type StageDeps } from "./stage.js";

export interface SweepDeps extends StageDeps {
  mailbox: Mailbox;
  ledger: Ledger;
  baseUrl: string;
  // Asks the model about a sender the rules cannot settle. Absent with no model.
  judge?: ((headers: MailHeaders) => Promise<"newsletter" | "other">) | undefined;
}

// Older mail was left in the inbox on purpose, or predates the agent.
export const SWEEP_QUERY = "in:inbox newer_than:14d";
const SWEEP_LIMIT = 100;

// The verdict after the model has had its say: "unclear" means nobody could tell.
async function decide(deps: Pick<SweepDeps, "ledger" | "judge">, headers: MailHeaders): Promise<Verdict> {
  const verdict = classify(headers, senders(deps.ledger, "skip"), senders(deps.ledger, "keep"));
  if (verdict !== "unclear" || !deps.judge) return verdict;
  try {
    return await deps.judge(headers);
  } catch (err) {
    log(`could not ask about a sender: ${errorText(err)}`);
    return "unclear";
  }
}

const describe = (headers: MailHeaders) => `"${headers.subject}" from ${headers.fromName || headers.fromAddress}`;

// Nothing will work until the owner renews a sign-in, so the sweep stops.
function signedOut(err: unknown): boolean {
  if (err instanceof ReadingLiteError) return err.status === 401 || err.status === 403;
  return err instanceof GoogleError && (err.status === 401 || /sign-in no longer works/.test(err.message));
}

// Returns a line for each thing that changed or newly failed; none means silence.
export async function sweep(deps: SweepDeps, tally = new Tally()): Promise<SweepResult> {
  const lines: string[] = [];
  const reading = (title: string, id: string) => markdownLink(title, publicReadingUrl(deps.baseUrl, id));
  const item = (title: string, id: string) => markdownLink(title, `${deps.baseUrl}/inbox/${id}`);
  // Oldest first, so the report reads in the order the mail came.
  const ids = (await deps.mailbox.search(SWEEP_QUERY, SWEEP_LIMIT)).reverse();
  for (const id of ids) {
    const before = deps.ledger.mail(id);
    // Settled already: a message back in the inbox was put there by the owner.
    if (before && !before.startsWith("problem:")) continue;
    let headers: MailHeaders | undefined;
    try {
      headers = mailHeaders(await deps.mailbox.headers(id));
      const verdict = await decide(deps, headers);
      if (verdict === "other") deps.ledger.recordMail(id, "other");
      if (verdict !== "newsletter") continue;

      const staged = await stageEmail(deps, await deps.mailbox.message(id));
      let done: string;
      switch (staged.kind) {
        case "cut-off":
          deps.ledger.recordMail(id, "cut-off");
          tally.add("cut-off", `Stops at a paywall, left in the Gmail inbox: ${describe(headers)}`);
          lines.push(`Stops at a paywall, so it stays in your Gmail inbox: ${describe(headers)}`);
          continue;
        case "empty":
          deps.ledger.recordMail(id, "empty");
          tally.add("empty", `Has no text, left in the Gmail inbox: ${describe(headers)}`);
          lines.push(`Has no text I can read, so it stays in your Gmail inbox: ${describe(headers)}`);
          continue;
        case "truncated":
          deps.ledger.recordMail(id, "truncated");
          tally.add("truncated", `Staged cut short, email left: ${item(staged.title, staged.itemId)}`);
          lines.push(`Too long for the inbox, so I staged what fits and left the email: ${item(staged.title, staged.itemId)}`);
          continue;
        case "exists":
          await deps.mailbox.archive(id);
          lines.push(`Already in your library: ${reading(staged.title, staged.readingId)}`);
          done = `Already in the library: ${reading(staged.title, staged.readingId)}`;
          break;
        case "in-inbox":
          await deps.mailbox.archive(id);
          lines.push(`Already in your inbox: ${item(staged.title, staged.itemId)}`);
          done = `Already in the inbox: ${item(staged.title, staged.itemId)}`;
          break;
        case "staged":
          await deps.mailbox.archive(id);
          lines.push(item(staged.title, staged.itemId));
          done = `Staged: ${item(staged.title, staged.itemId)}`;
          break;
      }
      deps.ledger.recordMail(id, "done");
      tally.add(staged.kind, done);
    } catch (err) {
      if (signedOut(err)) throw err;
      tally.add("problem", `Could not import ${headers ? describe(headers) : "a message"}: ${diagnostic(errorText(err))}`);
      const problem = `problem:${errorText(err)}`;
      // The same trouble at the next sweep is not news.
      if (problem === before) continue;
      deps.ledger.recordMail(id, problem);
      lines.push(`Could not import ${headers ? describe(headers) : "a message"}: ${errorText(err)}`);
    }
  }
  return { lines, counts: tally.counts, status: tally.status };
}

// What a sweep would do with each message. It changes nothing, here or there.
export async function listSweep(deps: Omit<SweepDeps, "client">): Promise<string[]> {
  const lines: string[] = [];
  for (const id of (await deps.mailbox.search(SWEEP_QUERY, SWEEP_LIMIT)).reverse()) {
    const headers = mailHeaders(await deps.mailbox.headers(id));
    const before = deps.ledger.mail(id);
    const verdict = before && !before.startsWith("problem:") ? "settled" : await decide(deps, headers);
    let detail = "";
    if (verdict === "newsletter") {
      const message = await deps.mailbox.message(id);
      const address = await webAddress(message, deps.send);
      const markdown = mailMarkdown(message);
      detail = `  ${Buffer.byteLength(markdown)} bytes${cutOff(markdown) ? ", stops at a paywall" : ""}  ${address.url}`;
    }
    const action = { newsletter: "import", skipped: "skip", other: "leave", unclear: "leave (unclear)", settled: "leave (settled)" }[verdict];
    lines.push(`${action}  ${describe(headers)} <${headers.fromAddress}>${detail}`);
  }
  return lines;
}
