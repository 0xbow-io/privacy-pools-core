import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { createApp } from "../../src/app.js";
import { RelayerConfig } from "../../src/config/index.js";
import { zCommonConfig } from "../../src/config/schemas.js";
import { ErrorCode } from "../../src/exceptions/base.exception.js";

const ALLOWED = "https://app.example.org";

async function restrictedApp() {
  const real = RelayerConfig.prototype.fullConfig;
  vi.spyOn(RelayerConfig.prototype, "fullConfig").mockImplementation(async function (this: RelayerConfig) {
    const config = await real.call(this);
    return { ...config, cors_allow_all: false, allowed_domains: [ALLOWED] };
  });
  return createApp();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CORS", () => {
  it("answers an allowed origin with CORS headers", async () => {
    const app = await restrictedApp();
    const res = await request(app).get("/ping").set("Origin", ALLOWED);
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
  });

  it("rejects another origin with 403, not 500", async () => {
    const app = await restrictedApp();
    const res = await request(app).get("/ping").set("Origin", "https://evil.example");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(ErrorCode.ORIGIN_NOT_ALLOWED);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows requests without an Origin header (non-browser clients)", async () => {
    const app = await restrictedApp();
    expect((await request(app).get("/ping")).status).toBe(200);
  });

  it("defaults to a list of separate, valid origins", () => {
    const allowed_domains = zCommonConfig.shape.allowed_domains.parse(undefined);
    expect(allowed_domains.length).toBeGreaterThan(1);
    for (const origin of allowed_domains) {
      expect(origin).not.toContain(",");
      expect(new URL(origin).origin).toBe(origin);
    }
  });
});
