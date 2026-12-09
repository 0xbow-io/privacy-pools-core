import { z } from "zod";
import type { Hash } from "viem";
import { loadConfig } from "./config.js";
import {
  MigrationRelayer,
  RequestTooLarge,
  StatusUnavailable,
  UnsupportedChain,
} from "./relayer.js";
import { InvalidCalldata } from "./validator.js";
import { logger, redact } from "./logger.js";

export interface HttpRequest {
  method: string;
  /** Path without query string, e.g. "/migrate" or "/migrate/status/0x..". */
  path: string;
  body: string | null;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Largest request body accepted, in bytes. A batch of 20 withdrawals is ~30 KB. */
export const MAX_BODY_BYTES = 512 * 1024;

const requestSchema = z
  .array(
    z.object({
      txId: z.number().int().positive(),
      chainId: z.number().int().positive(),
      to: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
      callData: z.string().regex(/^0x(?:[a-fA-F0-9]{2})+$/),
    }),
  )
  .min(1);

const json = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

let shared: MigrationRelayer | undefined;
/** One relayer per warm instance, built lazily so a config error surfaces as a 500, not a crash loop. */
export const getRelayer = (): MigrationRelayer =>
  (shared ??= new MigrationRelayer(loadConfig()));

/**
 * The whole HTTP surface, independent of the platform:
 *   POST /migrate                 body: [{ txId, chainId, to, callData }]
 *   GET  /migrate/status/:hash
 *   GET  /health
 * Paths are matched on their suffix so a platform prefix (/api, a stage name)
 * does not matter.
 */
export const handle = async (
  req: HttpRequest,
  relayer: () => MigrationRelayer = getRelayer,
): Promise<HttpResponse> => {
  const path = req.path.replace(/\/+$/, "");
  const method = req.method.toUpperCase();

  try {
    if (path.endsWith("/health")) {
      if (method !== "GET") return json(405, { error: "Method not allowed" });
      return json(200, { ok: true, address: relayer().address });
    }

    // POST /migrate/status { hash } keeps the hash out of the URL, so request
    // logs do not hold it. GET /migrate/status/:hash is what the v1 site calls
    // today, through its own server-side proxy.
    if (path.endsWith("/migrate/status")) {
      if (method !== "POST") return json(405, { error: "Method not allowed" });
      let hash: unknown;
      try {
        hash = (JSON.parse(req.body ?? "") as { hash?: unknown }).hash;
      } catch {
        return json(400, { error: "Request body is not valid JSON" });
      }
      if (typeof hash !== "string" || !/^0x[a-fA-F0-9]{64}$/.test(hash))
        return json(400, { error: "Invalid hash" });
      return json(200, await relayer().status(hash as Hash));
    }

    const statusMatch = /\/migrate\/status\/([^/]+)$/.exec(path);
    if (statusMatch) {
      if (method !== "GET") return json(405, { error: "Method not allowed" });
      const hash = statusMatch[1] as string;
      if (!/^0x[a-fA-F0-9]{64}$/.test(hash))
        return json(400, { error: "Invalid hash" });
      return json(200, await relayer().status(hash as Hash));
    }

    if (path.endsWith("/migrate")) {
      if (method !== "POST") return json(405, { error: "Method not allowed" });
      const raw = req.body ?? "";
      if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES)
        return json(413, { error: "Request body too large" });
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        return json(400, { error: "Request body is not valid JSON" });
      }
      const parsed = requestSchema.safeParse(parsedJson);
      if (!parsed.success) return json(400, { error: parsed.error.flatten() });

      const result = await relayer().migrate(
        parsed.data.map((t) => ({
          ...t,
          to: t.to as `0x${string}`,
          callData: t.callData as `0x${string}`,
        })),
      );
      // Same convention as the relayer this replaces: 502 only when nothing went out.
      return json(result.success.length === 0 ? 502 : 200, result);
    }

    return json(404, { error: "Not found" });
  } catch (e) {
    if (e instanceof InvalidCalldata || e instanceof UnsupportedChain)
      return json(400, { error: e.message });
    if (e instanceof RequestTooLarge) return json(413, { error: e.message });
    if (e instanceof StatusUnavailable)
      return json(502, { error: "Status lookup failed, try again" });
    logger.error("request failed", { detail: redact(e) });
    return json(500, { error: "Internal server error" });
  }
};
