import { createModuleLogger } from "./logger/index.js";
import { RelayerDatabase } from "./types/db.types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const DEFAULT_RETENTION_DAYS = 30;
/** Revert records drive the 24h revert limit, so never keep less than a day. */
export const MIN_RETENTION_DAYS = 1;

/** Days to keep stored requests, from REQUEST_RETENTION_DAYS. */
export function resolveRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["REQUEST_RETENTION_DAYS"];
  if (raw === undefined || raw === "") return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  if (!Number.isFinite(days)) return DEFAULT_RETENTION_DAYS;
  return Math.max(MIN_RETENTION_DAYS, days);
}

/** Deletes stored requests and revert records past the retention window. */
export async function pruneDatabase(
  db: RelayerDatabase,
  retentionDays: number,
  now: number = Date.now(),
): Promise<void> {
  const logger = createModuleLogger(pruneDatabase);
  try {
    const removed = await db.pruneOlderThan(now - retentionDays * DAY_MS);
    logger.info("Pruned old relay records", { retention_days: retentionDays, ...removed });
  } catch (error) {
    logger.error("Failed to prune old relay records", { error });
  }
}

/** Prunes now and then hourly; the timer doesn't keep the process alive. */
export function startRetention(db: RelayerDatabase, retentionDays = resolveRetentionDays()): NodeJS.Timeout {
  void pruneDatabase(db, retentionDays);
  const timer = setInterval(() => void pruneDatabase(db, retentionDays), HOUR_MS);
  timer.unref();
  return timer;
}
