import request from "supertest";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { createApp } from "../../src/app.js";
import {
  AuthError,
  ConfigError,
  ErrorCode,
  ForbiddenError,
  QuoterError,
  RateLimitError,
  RelayerError,
  SdkError,
  ValidationError,
  WithdrawalValidationError,
  ZkError,
} from "../../src/exceptions/base.exception.js";
import { errorHandlerMiddleware } from "../../src/middlewares/base.js";

function respond(err: Error) {
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })) };
  const next = vi.fn();
  errorHandlerMiddleware(err, {} as never, res as never, next);
  return { status: res.status.mock.calls[0]?.[0], body: json.mock.calls[0]?.[0], next };
}

const ALLOWED_KEYS = ["code", "details", "message"];

describe("error response shape", () => {
  const cases: [string, Error, number][] = [
    ["base RelayerError", RelayerError.assetNotSupported({ message: "no pool" }), 400],
    ["SdkError", SdkError.assetNotRegistered("no pool"), 400],
    ["ZkError", ZkError.invalidProof(), 400],
    ["RelayerError.unknown", RelayerError.unknown("boom"), 400],
    ["RelayerError.feeBpsOutOfBounds", RelayerError.feeBpsOutOfBounds({ message: "base fee at cap" }), 503],
    ["ValidationError", ValidationError.invalidInput({ message: "bad" }), 400],
    ["ConfigError", ConfigError.default("bad config"), 400],
    ["QuoterError", QuoterError.assetNotSupported("unknown asset"), 400],
    ["WithdrawalValidationError", WithdrawalValidationError.invalidWithdrawalAbi(), 422],
    ["AuthError", AuthError.unauthorized(), 401],
    ["ForbiddenError", ForbiddenError.originNotAllowed(), 403],
    ["RateLimitError", RateLimitError.tooManyRequests("quote", 10), 429],
  ];

  it.each(cases)("%s → flat { message, code, details }", (_name, err, status) => {
    const { status: got, body, next } = respond(err);
    expect(got).toBe(status);
    expect(Object.keys(body).every((k) => ALLOWED_KEYS.includes(k))).toBe(true);
    expect(body.code).toBe((err as RelayerError).code);
    expect(typeof body.message).toBe("string");
    expect(body).not.toHaveProperty("error");
    if (body.details !== undefined) {
      expect(typeof body.details).toBe("object");
    }
    expect(next).not.toHaveBeenCalled();
  });

  it("wraps string details as { message } and keeps structured details as they are", () => {
    expect(respond(QuoterError.assetNotSupported("no pool on chain 10")).body.details)
      .toEqual({ message: "no pool on chain 10" });
    expect(respond(QuoterError.feeExceedsPoolMax({ feeBPS: "1500", suggestedMinAmount: "1000" })).body.details)
      .toEqual({ feeBPS: "1500", suggestedMinAmount: "1000" });
  });

  it("answers unexpected errors with 500 in the same shape, without internals", () => {
    const { status, body } = respond(new Error("secret internals at /build/src/x.ts"));
    expect(status).toBe(500);
    expect(body).toEqual({ message: "Internal Server Error", code: ErrorCode.UNKNOWN });
  });

  it("gives /details and /quote the same body for an unsupported asset", async () => {
    const app = await createApp();
    const asset = "0x000000000000000000000000000000000000dEaD";
    const details = await request(app).get(`/relayer/details?chainId=31337&assetAddress=${asset}`);
    const quote = await request(app)
      .post("/relayer/quote")
      .send({ chainId: 31337, amount: "1000", asset, extraGas: false });
    for (const res of [details, quote]) {
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ErrorCode.ASSET_NOT_SUPPORTED);
      expect(res.body).not.toHaveProperty("error");
      expect(typeof res.body.details.message).toBe("string");
    }
  });

  it("answers unknown routes in the same shape", async () => {
    const app = await createApp();
    const res = await request(app).get("/no-such-route");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: "Route not found", code: ErrorCode.NOT_FOUND });
  });
});
