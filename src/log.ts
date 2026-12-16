const secrets = new Set<string>();

export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 6) secrets.add(value);
}

// Telegram puts the bot token in the request URL, so any fetch error may carry it.
export function redact(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.replaceAll(secret, "[redacted]");
  return out;
}

export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return redact(text);
}

export function log(message: string): void {
  console.error(redact(message));
}
