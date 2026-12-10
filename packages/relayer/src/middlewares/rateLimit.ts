import { NextFunction, Request, RequestHandler, Response } from "express";
import { isIP } from "node:net";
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

  // Traffic per summary window, so 429s for real users show up in the logs:
  // a busiest_client_share near 1 with many requests means every user shares
  // one bucket (shared IP, Tor exit, NAT, or a wrong trust-proxy setting).
  let stats = { since: now(), requests: 0, rejected: 0, perClient: new Map<string, number>(), limited: new Set<string>() };
  const flushStats = (t: number) => {
    if (stats.requests > 0) {
      const busiest = Math.max(...stats.perClient.values());
      const summary = {
        scope: name,
        limit,
        window_ms: t - stats.since,
        requests: stats.requests,
        rejected: stats.rejected,
        clients: stats.perClient.size,
        limited_clients: stats.limited.size,
        busiest_client_share: Number((busiest / stats.requests).toFixed(2)),
      };
      if (stats.rejected > 0) logger.warn("Rate limit summary", summary);
      else logger.info("Rate limit summary", summary);
    }
    stats = { since: t, requests: 0, rejected: 0, perClient: new Map(), limited: new Set() };
  };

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
    logClientIpResolution(req, logger);
    if (t - stats.since >= windowMs) flushStats(t);
    stats.requests += 1;
    if (stats.perClient.size < maxClients || stats.perClient.has(key)) {
      stats.perClient.set(key, (stats.perClient.get(key) ?? 0) + 1);
    }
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
      stats.rejected += 1;
      stats.limited.add(key);
      if (w.count === limit + 1) {
        logger.warn("Rate limit exceeded", { path: req.originalUrl, limit, window_ms: windowMs });
      }
      return next(RateLimitError.tooManyRequests(name, retryAfterSec));
    }
    next();
  };
}

let clientIpResolutionLogged = false;

/** Lets tests log the client IP resolution again. */
export function resetClientIpResolutionLog(): void {
  clientIpResolutionLogged = false;
}

/**
 * Logs once, on the first proxied request, how the client IP was resolved:
 * whether req.ip is a real client or the load balancer in front of the app.
 * If it's the load balancer, every user shares one rate-limit bucket. Only
 * counts and kinds are logged, never addresses.
 */
function logClientIpResolution(req: Request, logger: ReturnType<typeof createModuleLogger>): void {
  if (clientIpResolutionLogged) return;
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded === undefined) return; // direct hits (health checks) say nothing about the proxy
  clientIpResolutionLogged = true;

  const entries = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded)
    .split(",").map((e) => e.trim()).filter(Boolean).length;
  const ipKind = classifyIp(req.ip);
  const details = {
    trust_proxy: req.app?.get("trust proxy"),
    x_forwarded_for_entries: entries,
    resolved_ip_kind: ipKind,
  };
  if (ipKind === "public") {
    logger.info("Rate limiter client IP resolution", details);
  } else {
    logger.warn("Rate limiter keys on a proxy or private address; clients may share one limit (check TRUST_PROXY)", details);
  }
}

// Google front-end / load balancer ranges that appear as the peer on GCP.
const GOOGLE_FRONT_END_V4: [number, number][] = [
  [ipv4ToInt("35.191.0.0"), 16],
  [ipv4ToInt("130.211.0.0"), 22],
];
const PRIVATE_V4: [number, number][] = [
  [ipv4ToInt("10.0.0.0"), 8],
  [ipv4ToInt("172.16.0.0"), 12],
  [ipv4ToInt("192.168.0.0"), 16],
  [ipv4ToInt("169.254.0.0"), 16],
  [ipv4ToInt("127.0.0.0"), 8],
  [ipv4ToInt("100.64.0.0"), 10],
];

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inRanges(ip: number, ranges: [number, number][]): boolean {
  return ranges.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((ip & mask) >>> 0) === ((base & mask) >>> 0);
  });
}

/** Classifies an address without revealing it: client-looking or not. */
export function classifyIp(raw: string | undefined): "public" | "google-front-end" | "private" | "unknown" {
  if (!raw) return "unknown";
  const ip = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  const version = isIP(ip);
  if (version === 4) {
    const n = ipv4ToInt(ip);
    if (inRanges(n, GOOGLE_FRONT_END_V4)) return "google-front-end";
    if (inRanges(n, PRIVATE_V4)) return "private";
    return "public";
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)) return "private";
    return "public";
  }
  return "unknown";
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
