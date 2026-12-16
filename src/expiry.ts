const DAY = 24 * 60 * 60_000;
const WARN_DAYS = 7;

// reading-lite ends a token at a time of day the captain may not have noted, so
// the date itself counts as expired.
export function daysLeft(expires: string, now: number): number {
  return Math.ceil((Date.parse(`${expires}T00:00:00Z`) - now) / DAY);
}

export function expiryWarning(expires: string | undefined, now: number): string | null {
  if (!expires) return null;
  const days = daysLeft(expires, now);
  if (days > WARN_DAYS) return null;
  const when = days <= 0 ? "has expired" : `ends in ${days} day${days === 1 ? "" : "s"}`;
  return `The reading-lite token ${when} (${expires}). Mint a new one in reading-lite's settings and rerun the setup script.`;
}
