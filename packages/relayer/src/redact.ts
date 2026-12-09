/**
 * Reduces a URL to its origin so it can be logged. RPC URLs usually carry
 * the provider API key in the path, query or userinfo, all of which are
 * dropped. Anything that does not parse as a URL is fully redacted.
 */
export function redactUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(url);
    const hasMore =
      parsed.username !== "" ||
      parsed.password !== "" ||
      (parsed.pathname !== "" && parsed.pathname !== "/") ||
      parsed.search !== "" ||
      parsed.hash !== "";
    return hasMore ? `${parsed.origin}/<redacted>` : parsed.origin;
  } catch {
    return "<redacted>";
  }
}
