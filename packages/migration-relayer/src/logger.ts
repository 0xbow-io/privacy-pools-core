/**
 * One JSON line per event, which CloudWatch, Cloud Logging and Vercel all
 * index. Only the chain and the outcome are logged: no txId, no hash, no
 * calldata. The platform's own request log holds the caller's IP and time, and
 * a hash next to it would tie that IP to the migrated notes.
 */
const emit = (
  level: "info" | "warn" | "error",
  message: string,
  context: Record<string, unknown>,
) => {
  const line = JSON.stringify({ level, message, ...context });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

export const logger = {
  info: (message: string, context: Record<string, unknown> = {}) =>
    emit("info", message, context),
  warn: (message: string, context: Record<string, unknown> = {}) =>
    emit("warn", message, context),
  error: (message: string, context: Record<string, unknown> = {}) =>
    emit("error", message, context),
};

/**
 * RPC errors from viem embed the full request URL, and RPC URLs usually carry
 * an API key. Keep the message, drop anything that looks like a URL.
 */
export const redact = (e: unknown): string => {
  // viem errors carry the request body (a signed raw tx) and calldata in their
  // full message; shortMessage is just the reason.
  const parts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; cur instanceof Error && depth < 4; depth += 1) {
    const short = (cur as { shortMessage?: unknown }).shortMessage;
    parts.push(typeof short === "string" ? short : cur.message);
    cur = cur.cause;
  }
  const text = parts.length ? parts.join(" <- ") : String(e);
  return text
    .replace(/Request body:[\s\S]*?(?=\n\S+:|$)/g, "Request body: <redacted>")
    .replace(
      /\b(?:data|raw|serializedTransaction)["']?:\s*"?0x[0-9a-fA-F]+/gi,
      "data: <redacted>",
    )
    .replace(/0x[0-9a-fA-F]{66,}/g, "<hex>")
    .replace(/\b(?:https?|wss?):\/\/[^\s"')]+/gi, "<url>")
    .slice(0, 500);
};
