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

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

/** Redacts every URL found in free text (see redactUrl). */
export function redactUrls(text: string): string {
  return text.replace(URL_PATTERN, (url) => redactUrl(url) ?? "<redacted>");
}

interface ViemLikeError {
  name?: string;
  shortMessage?: string;
  reason?: string;
  data?: { errorName?: string };
  walk?: (fn: (e: unknown) => boolean) => unknown;
}

/**
 * Builds a message about a failed chain call that is safe to return to API
 * clients. viem error messages and metaMessages embed the RPC URL (and with
 * it the provider API key) on transport errors, so only the contract revert
 * name/reason or viem's short summary is kept, with any URL redacted.
 */
export function safeChainErrorMessage(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "Unknown error";
  }
  const err = error as ViemLikeError;
  if (typeof err.walk === "function") {
    const reverted = err.walk(
      (e) => (e as ViemLikeError | null)?.name === "ContractFunctionRevertedError",
    ) as ViemLikeError | null;
    if (reverted?.name === "ContractFunctionRevertedError") {
      const reason = reverted.data?.errorName ?? reverted.reason;
      return reason ? `Contract reverted: ${redactUrls(reason)}` : "Contract reverted";
    }
    if (err.shortMessage) {
      return redactUrls(err.shortMessage);
    }
  }
  if (error instanceof Error) {
    return redactUrls(error.message.split("\n")[0] ?? "Unknown error");
  }
  return "Unknown error";
}
