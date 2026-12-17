// Counts the links on each site. Runs with no libraries: only the language's own
// built-ins exist where it runs.
export function transform(links: string[]): string[] {
  const counts: Record<string, number> = {};
  for (const link of links) {
    const match = /^https?:\/\/([^\/:?#]+)/i.exec(link);
    if (!match) continue;
    const host = match[1]!.toLowerCase().replace(/^www\./, "");
    counts[host] = (counts[host] ?? 0) + 1;
  }
  return Object.keys(counts)
    .sort((a, b) => counts[b]! - counts[a]! || (a < b ? -1 : 1))
    .map((host) => `${host}: ${counts[host]}`);
}
