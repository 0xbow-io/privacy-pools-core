import { NextFunction, Request, RequestHandler, Response } from "express";
import { RateLimitError } from "../exceptions/base.exception.js";
import { createModuleLogger } from "../logger/index.js";

interface Window {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  /** Requests allowed per client per window; 0 disables the limiter. */
  limit: number;
  windowMs: number;
  /** Label used in logs and the error, e.g. "relay". */
  name: string;
  /** Upper bound on tracked clients, so the limiter itself can't exhaust memory. */
  maxClients?: number;
  now?: () => number;
}

/**
 * Fixed-window, per-client-IP rate limiter kept in process memory.
 *
 * Per instance only: with several replicas the effective limit is multiplied
 * by the replica count. The client IP comes from `req.ip`, so the app's
 * "trust proxy" setting must match the deployment (see resolveTrustProxy).
 */
export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const { limit, windowMs, name, maxClients = 50_000, now = Date.now } = options;
  const logger = createModuleLogger(createRateLimiter, [name]);
  const windows = new Map<string, Window>();

  const prune = (t: number) => {
    for (const [key, w] of windows) {
      if (w.resetAt <= t) windows.delete(key);
    }
    // Still full after dropping expired windows (e.g. a flood of distinct IPs):
    // start over rather than grow without bound.
    if (windows.size >= maxClients) windows.clear();
  };

  return (req: Request, res: Response, next: NextFunction) => {
    if (limit <= 0) return next();

    const t = now();
    const key = req.ip ?? "unknown";
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      if (windows.size >= maxClients) prune(t);
      w = { count: 0, resetAt: t + windowMs };
      windows.set(key, w);
    }
    w.count += 1;

    if (w.count > limit) {
      const retryAfterSec = Math.max(1, Math.ceil((w.resetAt - t) / 1000));
      res.setHeader("Retry-After", retryAfterSec.toString());
      if (w.count === limit + 1) {
        logger.warn("Rate limit exceeded", { path: req.originalUrl, limit, window_ms: windowMs });
      }
      return next(RateLimitError.tooManyRequests(name, retryAfterSec));
    }
    next();
  };
}

/** Reads a non-negative integer from the environment, falling back to `fallback`. */
export function envLimit(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Express "trust proxy" value from TRUST_PROXY: the number of proxy hops in
 * front of the app (Cloud Run: 1, the default), or "false"/"0" when the app
 * is exposed directly. With the wrong value, clients either share one limit
 * (the proxy's IP) or can pick their own IP via X-Forwarded-For.
 */
export function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): number | false {
  const raw = env["TRUST_PROXY"];
  if (raw === undefined || raw === "") return 1;
  if (raw === "false") return false;
  const hops = Number(raw);
  if (!Number.isInteger(hops) || hops < 0) return 1;
  return hops === 0 ? false : hops;
}

const MINUTE = 60_000;

/** Route limiters, per client IP per minute, overridable through env vars. */
export const rateLimits = {
  relay: () => createRateLimiter({ name: "relay", windowMs: MINUTE, limit: envLimit("RATE_LIMIT_RELAY_PER_MIN", 10) }),
  quote: () => createRateLimiter({ name: "quote", windowMs: MINUTE, limit: envLimit("RATE_LIMIT_QUOTE_PER_MIN", 60) }),
  details: () => createRateLimiter({ name: "details", windowMs: MINUTE, limit: envLimit("RATE_LIMIT_DETAILS_PER_MIN", 120) }),
  admin: () => createRateLimiter({ name: "admin", windowMs: MINUTE, limit: envLimit("RATE_LIMIT_ADMIN_PER_MIN", 30) }),
};
