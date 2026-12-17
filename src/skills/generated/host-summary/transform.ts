// Counts how often each site appears in a list of hostnames. Runs with no
// libraries: only the language's own built-ins exist where it runs.
export function transform(hosts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const host of hosts) {
    const site = host.replace(/^www\./, "");
    counts.set(site, (counts.get(site) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([site, count]) => `${site}: ${count}`);
}
