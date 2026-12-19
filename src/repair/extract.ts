import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

export interface Article {
  markdown: string;
  title?: string;
}

// Shorter than this is a shell, an error page or a challenge, not an article.
const MIN_TEXT_CHARS = 400;

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
turndown.remove(["script", "style", "noscript", "iframe"]);

export function htmlToMarkdown(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return turndown.turndown(document.body as unknown as HTMLElement).trim();
}

// Publishers mark a page whose full text is paid for, for search engines.
export function paywalled(document: Document): boolean {
  return [...document.querySelectorAll('script[type="application/ld+json"]')].some((script) =>
    /"isAccessibleForFree"\s*:\s*"?false/i.test(script.textContent ?? ""),
  );
}

export function extractArticle(html: string, address: string): Article {
  const { document } = parseHTML(html);
  if (paywalled(document as unknown as Document)) {
    throw new Error("the page holds only a preview behind a paywall");
  }
  // Staged text is read away from its site, where a relative link leads nowhere.
  for (const [selector, attribute] of [["a[href]", "href"], ["img[src]", "src"]] as const) {
    for (const element of document.querySelectorAll(selector)) {
      try {
        element.setAttribute(attribute, new URL(element.getAttribute(attribute)!, address).toString());
      } catch {
        // Left as written: an address that does not parse is still the page's own.
      }
    }
  }
  const article = new Readability(document as unknown as Document).parse();
  const text = article?.textContent?.trim() ?? "";
  if (!article?.content || text.length < MIN_TEXT_CHARS) throw new Error("the page held no article text");
  const title = article.title?.trim();
  return { markdown: htmlToMarkdown(article.content), ...(title ? { title } : {}) };
}
