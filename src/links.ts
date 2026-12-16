// reading-lite's lookup matches the exact URL string it was given, so dedup
// asks about every spelling a source is commonly saved under.

export interface Link {
  // One key per source, whatever the spelling.
  key: string;
  submitUrl: string;
  variants: string[];
}

const TRACKING = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid|igshid)$/i;
const X_HOSTS = new Set(["x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com"]);

export function extractUrls(text: string): string[] {
  return (text.match(/https?:\/\/[^\s<>"']+/gi) ?? []).map((raw) => {
    let url = raw.replace(/[.,;:!?]+$/, "");
    // A closing bracket ends the sentence around the link unless the link opened it.
    while (url.endsWith(")") && url.split("(").length < url.split(")").length) url = url.slice(0, -1);
    return url;
  });
}

function youtubeId(url: URL, host: string): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  let id: string | null | undefined;
  if (host === "youtu.be") id = segments[0];
  else if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") id = url.searchParams.get("v");
    else if (["shorts", "live", "embed"].includes(segments[0] ?? "")) id = segments[1];
  }
  return id && /^[A-Za-z0-9_-]{6,24}$/.test(id) ? id : null;
}

export function parseLink(raw: string): Link | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");

  const video = youtubeId(url, host);
  if (video) {
    const submitUrl = `https://www.youtube.com/watch?v=${video}`;
    return {
      key: `youtube:${video}`,
      submitUrl,
      variants: unique([
        submitUrl,
        `https://youtube.com/watch?v=${video}`,
        `https://m.youtube.com/watch?v=${video}`,
        `https://youtu.be/${video}`,
        `https://www.youtube.com/shorts/${video}`,
        `https://www.youtube.com/live/${video}`,
        `https://www.youtube.com/embed/${video}`,
        raw,
      ]),
    };
  }

  const status = X_HOSTS.has(host) ? /^\/(?:i\/web|([^/]+))\/status\/(\d+)/.exec(url.pathname) : null;
  if (status) {
    const user = status[1] ?? "i";
    const id = status[2]!;
    const path = `${user}/status/${id}`;
    const submitUrl = `https://x.com/${path}`;
    return {
      key: `x:${id}`,
      submitUrl,
      variants: unique([
        submitUrl,
        `https://twitter.com/${path}`,
        `https://mobile.twitter.com/${path}`,
        `https://x.com/i/status/${id}`,
        raw,
      ]),
    };
  }

  for (const name of [...url.searchParams.keys()]) {
    if (TRACKING.test(name)) url.searchParams.delete(name);
  }
  url.hash = "";
  const submitUrl = url.toString();
  const path = url.pathname.replace(/\/+$/, "");
  const query = new URLSearchParams(url.searchParams);
  query.sort();
  const slashed = new URL(submitUrl);
  slashed.pathname = url.pathname.endsWith("/") ? path || "/" : `${url.pathname}/`;
  const rehosted = new URL(submitUrl);
  rehosted.hostname = url.hostname.startsWith("www.") ? host : `www.${host}`;
  return {
    key: `url:${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${path}${query.size ? `?${query}` : ""}`,
    submitUrl,
    variants: unique([submitUrl, raw, slashed.toString(), rehosted.toString()]),
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
