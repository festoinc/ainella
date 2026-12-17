export function playwrightJsonOutputFile(): string | undefined {
  const value = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
