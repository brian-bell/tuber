// When a link cannot be read in full, the owner's own copy in Gmail is the only
// other source used: never cookies, archive sites or mirrors.
import { mailHeaders, webAddress } from "./email.js";
import type { Mailbox, Message } from "./gmail.js";
import { markdownLink, publicReadingUrl, type ImportResult } from "./importer.js";
import type { Ledger } from "./ledger.js";
import { parseLink, type Link } from "./links.js";
import { classify, senders } from "./newsletters.js";
import { isPaywalled } from "./paywalled.js";
import { stageEmail, type StageDeps } from "./stage.js";

export interface RecoverDeps extends StageDeps {
  mailbox: Mailbox;
  ledger: Ledger;
  baseUrl: string;
}

// Failures that mean the page would not be shown to reading-lite.
const REFUSED = /bad response status (401|402|403|451)\b|paywall|log ?in|sign ?in|subscribers? only/i;
const CANDIDATES = 20;

const words = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Searches that each find a post's email in some case. A result counts only if
// the email's own web address is the post's.
function searches(link: Link, title: string | undefined): string[] {
  const url = new URL(link.submitUrl);
  const publication = /^([a-z0-9-]+)\.substack\.com$/i.exec(url.hostname)?.[1];
  const slug = words(url.pathname.split("/").filter(Boolean).at(-1) ?? "");
  return [
    ...(title && words(title) ? [`subject:(${words(title)})`] : []),
    ...(slug ? [slug] : []),
    ...(publication ? [`from:${publication}@substack.com`] : []),
  ];
}

export async function findEmail(deps: RecoverDeps, link: Link, title?: string): Promise<Message | undefined> {
  const seen = new Set<string>();
  for (const query of searches(link, title)) {
    for (const id of await deps.mailbox.search(query, 10)) {
      if (seen.has(id) || seen.size >= CANDIDATES) continue;
      seen.add(id);
      const message = await deps.mailbox.message(id);
      const address = await webAddress(message, deps.send);
      if (address.web && parseLink(address.url)!.key === link.key) return message;
    }
  }
  return undefined;
}

// What to add to the reply for this link, or nothing when the reading is whole.
export async function recover(deps: RecoverDeps, raw: string, result: ImportResult): Promise<string | undefined> {
  const link = parseLink(result.url ?? raw);
  // Posts on X and videos are not sent as newsletters.
  if (!link || !link.key.startsWith("url:")) return undefined;
  const address = result.url ?? link.submitUrl;
  let state: "failed" | "preview";
  if (result.status === "failed" && REFUSED.test(result.error ?? "")) state = "failed";
  else if (result.status === "ready" && (await isPaywalled(address, deps.send))) state = "preview";
  else return undefined;

  const message = await findEmail(deps, link, result.title);
  if (!message) return "The page is not free to read, and I found no email with this post.";
  const staged = await stageEmail(deps, message, { url: address, state });
  if (staged.kind === "cut-off" || staged.kind === "empty") {
    return "The email stops at the paywall too, so there is no full text to add.";
  }
  const where =
    staged.kind === "exists"
      ? markdownLink(staged.title, publicReadingUrl(deps.baseUrl, staged.readingId))
      : markdownLink(staged.title, `${deps.baseUrl}/inbox/${staged.itemId}`);
  if (staged.kind === "exists") return `The full text is already in your library: ${where}`;
  if (staged.kind === "truncated") return `The page is not free to read. Your email is too long for the inbox, so I staged what fits: ${where}`;
  // A skipped sender's mail stays where the owner reads it.
  if (classify(mailHeaders(message), senders(deps.ledger, "skip")) !== "skipped") {
    await deps.mailbox.archive(message.id);
    deps.ledger.recordMail(message.id, "done");
  }
  return `The page is not free to read, so I staged the full text from your email: ${where}`;
}
