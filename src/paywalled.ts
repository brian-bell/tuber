// Whether a post's own page says it is not free to read. reading-lite drops the
// paywall notice when it converts a page, so its reading cannot say.

// What publishers declare for search engines, and Substack's own paywall block.
const DECLARED = /"isAccessibleForFree"\s*:\s*"?false|data-testid="paywall"/i;
const PAGE_LIMIT = 3_000_000;

// An ordinary anonymous request: no cookies, and nothing but the page itself.
export async function isPaywalled(url: string, send: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await send(url, { headers: { "user-agent": "tuber" }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 401 || res.status === 402) return true;
    if (!res.ok || !res.body) return false;
    const decoder = new TextDecoder();
    let page = "";
    for await (const chunk of res.body) {
      page += decoder.decode(chunk as Uint8Array, { stream: true });
      if (DECLARED.test(page)) return true;
      if (page.length > PAGE_LIMIT) break;
    }
    return false;
  } catch {
    return false;
  }
}
