import { NextFunction, Request, Response } from "express";
import { RelayerError, WithdrawalValidationError, QuoterError } from "../exceptions/base.exception.js";
import { RelayerMarshall } from "../types.js";
import { AuthError, ConfigError, ForbiddenError, RateLimitError, ValidationError } from "../exceptions/base.exception.js";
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
  next: NextFunction,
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
  if (err instanceof RelayerError) {
    
    const { message, code, details } = err;
    const errorResponse = { message, code, details }
    if (err instanceof RateLimitError) {
      res.status(429).json(errorResponse);
    } else if (err instanceof ForbiddenError) {
      res.status(403).json(errorResponse);
    } else if (err instanceof AuthError) {
      res.status(401).json(errorResponse);
    } else if (err instanceof ConfigError) {
      res.status(400).json(errorResponse);
    } else if (err instanceof ValidationError) {
      res.status(400).json(errorResponse);
    } else if (err instanceof WithdrawalValidationError) {
      res.status(422).json(errorResponse);
    } else if (err instanceof QuoterError) {
      res.status(400).json(errorResponse);
    } else {
      // Handle other RelayerError types
      res.status(400).json({ error: err.toJSON() });
    }
  } else {
    res.status(500).json({ error: "Internal Server Error" });
  }
  next();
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
  res.status(404).json({ error: "Route not found" });
}
