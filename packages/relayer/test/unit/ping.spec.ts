import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { createApp } from "../../src/app.js";
import { notFoundMiddleware } from "../../src/middlewares/base.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("/ping", () => {
  it("answers pong without falling through to the 404 handler", async () => {
    const output: string[] = [];
    const capture = (chunk: unknown) => {
      output.push(String(chunk));
      return true;
    };
    const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream };
    for (const stream of [process.stdout, process.stderr, streams._stdout, streams._stderr]) {
      if (stream) vi.spyOn(stream, "write").mockImplementation(capture as never);
    }
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    // Express only reports errors like ERR_HTTP_HEADERS_SENT outside NODE_ENV=test.
    vi.stubEnv("NODE_ENV", "production");
    const app = await createApp();
    const res = await request(app).get("/ping");
    // Let anything the request scheduled after responding run.
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toBe(200);
    expect(res.text).toBe("pong");
    expect(consoleError).not.toHaveBeenCalled();
    expect(output.join("")).not.toContain("ERR_HTTP_HEADERS_SENT");
  });
});

describe("notFoundMiddleware", () => {
  function res(headersSent: boolean) {
    const r = { headersSent, writableFinished: false, status: vi.fn(() => r), json: vi.fn(() => r) };
    return r;
  }

  it("leaves a response that has started but not finished flushing alone", () => {
    const r = res(true);
    const next = vi.fn();
    notFoundMiddleware({} as never, r as never, next);
    expect(r.status).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("answers 404 when nothing has responded, and ends the chain", () => {
    const r = res(false);
    const next = vi.fn();
    notFoundMiddleware({} as never, r as never, next);
    expect(r.status).toHaveBeenCalledWith(404);
    expect(next).not.toHaveBeenCalled();
  });

  it("answers unknown routes with 404 in the app", async () => {
    const app = await createApp();
    const response = await request(app).get("/no-such-route");
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: "Route not found", code: "NOT_FOUND" });
  });
});
