import { NextFunction, Request, Response } from "express";
import { ErrorCode, RelayerError, WithdrawalValidationError } from "../exceptions/base.exception.js";
import { RelayerMarshall } from "../types.js";
import { AuthError, ForbiddenError, RateLimitError } from "../exceptions/base.exception.js";
import { createModuleLogger } from "../logger/index.js";

const logger = createModuleLogger(errorHandlerMiddleware);
/**
 * Middleware to attach a marshaller function to the response locals.
 * This function formats the response data in a standardized way.
 *
 * @param {Request} _req - Express request object (unused).
 * @param {Response} res - Express response object.
 * @param {NextFunction} next - Express next function.
 */
export function marshalResponseMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  res.locals.marshalResponse = (data: RelayerMarshall) => ({
    ...data.toJSON(),
  });
  next();
}

/**
 * Middleware to handle errors and send appropriate responses.
 *
 * @param {Error} err - The error object.
 * @param {Request} _req - Express request object (unused).
 * @param {Response} res - Express response object.
 * @param {NextFunction} next - Express next function.
 */
export function errorHandlerMiddleware(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction, // Express needs four parameters to treat this as an error handler.
) {
  if (err instanceof RateLimitError) {
    // Already logged once per client and window by the limiter.
  } else if (err instanceof RelayerError) {
    // Client errors: their details echo the request (validation issues,
    // nullifiers, amounts), so log the code and message only.
    logger.warn("Request failed", { name: err.name, code: err.code, message: err.message });
  } else {
    logger.error(err);
  }
  // Every error body has the same shape: { message, code, details? }, where
  // details is always an object (a string becomes { message }).
  if (err instanceof RelayerError) {
    const { message, code } = err;
    const details = typeof err.details === "string" ? { message: err.details } : err.details;
    res.status(errorStatus(err)).json({ message, code, details });
  } else {
    res.status(500).json({ message: "Internal Server Error", code: ErrorCode.UNKNOWN });
  }
}

/**
 * Conditions on the relayer's side, not the client's: the client may retry or
 * use another relayer. FEE_BPS_OUT_OF_BOUNDS lasts until the operator fixes the
 * config, so retrying the same relayer won't help.
 */
const UNAVAILABLE_CODES: ReadonlySet<ErrorCode> = new Set([
  ErrorCode.FEE_BPS_OUT_OF_BOUNDS,
  ErrorCode.RELAYER_OUT_OF_FUNDS,
  ErrorCode.RELAYER_BUSY,
  ErrorCode.RPC_UNAVAILABLE,
]);

function errorStatus(err: RelayerError): number {
  if (err instanceof RateLimitError) return 429;
  if (err instanceof ForbiddenError) return 403;
  if (err instanceof AuthError) return 401;
  if (err instanceof WithdrawalValidationError) return 422;
  if (UNAVAILABLE_CODES.has(err.code)) return 503;
  // ConfigError, ValidationError, QuoterError, SdkError and the base class.
  return 400;
}

/**
 * Middleware to handle 404 (Not Found) responses.
 * If no response has been sent, it returns a 404 error.
 *
 * @param {Request} _req - Express request object (unused).
 * @param {Response} res - Express response object.
 * @param {NextFunction} _next - Express next function (unused: the chain ends here).
 */
export function notFoundMiddleware(
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  // Handlers that call next() after responding end up here. headersSent is
  // set as soon as a response starts; writableFinished only once it has been
  // flushed, so checking that sent a second response (ERR_HTTP_HEADERS_SENT).
  if (res.headersSent) return;
  res.status(404).json({ message: "Route not found", code: ErrorCode.NOT_FOUND });
}
