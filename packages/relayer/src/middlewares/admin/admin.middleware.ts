import { createHash, timingSafeEqual } from "crypto";
import { NextFunction, Request, RequestHandler, Response } from "express";
import { AuthError, ConfigError } from "../../exceptions/base.exception.js";
import { createModuleLogger } from "../../logger/index.js";

export const MIN_ADMIN_API_KEY_LENGTH = 32;

/**
 * Reads the admin API key from ADMIN_API_KEY.
 *
 * Returns null when it is unset or empty: the admin API is then disabled
 * (no /admin routes are mounted). A key shorter than
 * MIN_ADMIN_API_KEY_LENGTH is a misconfiguration and refuses startup.
 * The key itself is never logged.
 */
export function resolveAdminApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env["ADMIN_API_KEY"];
  if (key === undefined || key === "") {
    return null;
  }
  if (key.length < MIN_ADMIN_API_KEY_LENGTH) {
    throw ConfigError.default(
      `ADMIN_API_KEY must be at least ${MIN_ADMIN_API_KEY_LENGTH} characters`,
    );
  }
  return key;
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

/**
 * Middleware that requires the `x-api-key` header to equal the admin key.
 * Both sides are hashed first so the comparison is constant-time and
 * independent of the provided key's length. Provided keys are never logged.
 */
export function createAdminMiddleware(adminApiKey: string): RequestHandler {
  const logger = createModuleLogger(createAdminMiddleware);
  const expected = sha256(adminApiKey);

  return (req: Request, _res: Response, next: NextFunction) => {
    const provided = req.headers["x-api-key"];
    const valid =
      typeof provided === "string" &&
      provided !== "" &&
      timingSafeEqual(sha256(provided), expected);

    if (!valid) {
      logger.warn("Admin API: rejected request with missing or invalid api key", {
        method: req.method,
        path: req.originalUrl,
      });
      return next(AuthError.unauthorized());
    }

    next();
  };
}
