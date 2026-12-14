import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { createApp } from "../../src/app.js";
import { ErrorCode, ZkError } from "../../src/exceptions/base.exception.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { errorHandlerMiddleware } from "../../src/middlewares/base.js";
import { classifyIp, createRateLimiter, envLimit, resetClientIpResolutionLog, resolveTrustProxy } from "../../src/middlewares/rateLimit.js";
import { SqliteDatabase } from "../../src/providers/sqlite.provider.js";
import { pruneDatabase, resolveRetentionDays } from "../../src/retention.js";
import { PrivacyPoolRelayer } from "../../src/services/privacyPoolRelayer.service.js";
import { ChainId } from "../../src/types.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";
import { RelayerDatabase } from "../../src/types/db.types.js";

function limitedApp(limit: number, now: () => number, maxClients?: number) {
  const app = express();
  app.set("trust proxy", 1);
  app.get("/x", createRateLimiter({ name: "test", limit, windowMs: 60_000, now, maxClients }), (_req, res) => {
    res.status(200).send("ok");
  });
  app.use(errorHandlerMiddleware);
  return app;
}

describe("createRateLimiter", () => {
  it("allows `limit` requests per window, then answers 429 with Retry-After", async () => {
    let t = 0;
    const app = limitedApp(3, () => t);
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get("/x")).status).toBe(200);
    }
    t = 15_000;
    const blocked = await request(app).get("/x");
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe(ErrorCode.RATE_LIMITED);
    expect(blocked.headers["retry-after"]).toBe("45");
  });

  it("starts a new window after windowMs", async () => {
    let t = 0;
    const app = limitedApp(1, () => t);
    expect((await request(app).get("/x")).status).toBe(200);
    expect((await request(app).get("/x")).status).toBe(429);
    t = 60_000;
    expect((await request(app).get("/x")).status).toBe(200);
  });

  it("limits each client IP separately", async () => {
    const app = limitedApp(1, () => 0);
    expect((await request(app).get("/x").set("X-Forwarded-For", "203.0.113.1")).status).toBe(200);
    expect((await request(app).get("/x").set("X-Forwarded-For", "203.0.113.1")).status).toBe(429);
    expect((await request(app).get("/x").set("X-Forwarded-For", "203.0.113.2")).status).toBe(200);
  });

  it("uses the address the trusted proxy appended, not one the client prepended", async () => {
    const app = limitedApp(1, () => 0);
    // Cloud Run appends the real client IP; a client-supplied entry comes first.
    expect((await request(app).get("/x").set("X-Forwarded-For", "6.6.6.6, 203.0.113.9")).status).toBe(200);
    expect((await request(app).get("/x").set("X-Forwarded-For", "7.7.7.7, 203.0.113.9")).status).toBe(429);
  });

  it("is disabled with a limit of 0", async () => {
    const app = limitedApp(0, () => 0);
    for (let i = 0; i < 5; i++) {
      expect((await request(app).get("/x")).status).toBe(200);
    }
  });

  it("keeps tracking bounded under a flood of distinct IPs", async () => {
    const app = limitedApp(1, () => 0, 3);
    for (let i = 0; i < 10; i++) {
      expect((await request(app).get("/x").set("X-Forwarded-For", `198.51.100.${i}`)).status).toBe(200);
    }
    // At the 3-client cap the table was reset, so the first IP's window is gone:
    // memory stays bounded (at the cost of forgetting counts during a flood).
    expect((await request(app).get("/x").set("X-Forwarded-For", "198.51.100.0")).status).toBe(200);
  });
});

function captureLogs(): () => string {
  const output: string[] = [];
  const capture = (chunk: unknown) => {
    output.push(String(chunk));
    return true;
  };
  const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream };
  for (const stream of [process.stdout, process.stderr, streams._stdout, streams._stderr]) {
    if (stream) vi.spyOn(stream, "write").mockImplementation(capture as never);
  }
  return () => output.join("");
}

function summaries(logs: string): Record<string, number | string>[] {
  return logs.split("\n").filter((l) => l.includes("Rate limit summary")).map((l) => JSON.parse(l));
}

describe("rate limit observability", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetClientIpResolutionLog();
  });

  it("logs a per-window summary of requests, 429s and clients", async () => {
    let t = 0;
    const app = limitedApp(2, () => t);
    const logs = captureLogs();
    const ip = (a: string) => ({ "X-Forwarded-For": a });
    for (let i = 0; i < 4; i++) await request(app).get("/x").set(ip("203.0.113.1"));
    await request(app).get("/x").set(ip("203.0.113.2"));

    t = 60_000; // next window: the first request flushes the previous one
    await request(app).get("/x").set(ip("203.0.113.3"));

    const [summary] = summaries(logs());
    expect(summary).toMatchObject({
      scope: "test", limit: 2, requests: 5, rejected: 2, clients: 2, limited_clients: 1, busiest_client_share: 0.8,
      level: "warn",
    });
  });

  it("shows everyone sharing one bucket as busiest_client_share 1", async () => {
    let t = 0;
    const app = limitedApp(100, () => t);
    const logs = captureLogs();
    // A proxy that isn't trusted correctly: every user resolves to the same address.
    for (let i = 0; i < 5; i++) await request(app).get("/x").set("X-Forwarded-For", "35.191.10.20");
    t = 60_000;
    await request(app).get("/x");
    expect(summaries(logs())[0]).toMatchObject({ clients: 1, busiest_client_share: 1, rejected: 0, level: "info" });
  });

  it("warns once when the limiter keys on a Google front-end address", async () => {
    const app = limitedApp(100, () => 0);
    const logs = captureLogs();
    await request(app).get("/x"); // no proxy header: says nothing, not logged
    await request(app).get("/x").set("X-Forwarded-For", "203.0.113.7, 35.191.10.20");
    await request(app).get("/x").set("X-Forwarded-For", "203.0.113.7, 35.191.10.20");
    const out = logs();
    expect(out.split("TRUST_PROXY").length - 1).toBe(1);
    expect(out).toContain('"resolved_ip_kind":"google-front-end"');
    expect(out).toContain('"x_forwarded_for_entries":2');
  });

  it("reports a public client IP as resolved correctly", async () => {
    const app = limitedApp(100, () => 0);
    const logs = captureLogs();
    await request(app).get("/x").set("X-Forwarded-For", "203.0.113.7");
    expect(logs()).toContain('"resolved_ip_kind":"public"');
    expect(logs()).not.toContain("TRUST_PROXY");
  });

  it("never logs client addresses", async () => {
    let t = 0;
    const app = limitedApp(1, () => t);
    const logs = captureLogs();
    await request(app).get("/x").set("X-Forwarded-For", "198.51.100.23");
    await request(app).get("/x").set("X-Forwarded-For", "198.51.100.23");
    t = 60_000;
    await request(app).get("/x").set("X-Forwarded-For", "198.51.100.24");
    expect(logs()).not.toContain("198.51.100");
  });

  it("classifies addresses", () => {
    expect(classifyIp("203.0.113.7")).toBe("public");
    expect(classifyIp("::ffff:35.191.4.2")).toBe("google-front-end");
    expect(classifyIp("130.211.1.9")).toBe("google-front-end");
    expect(classifyIp("10.1.2.3")).toBe("private");
    expect(classifyIp("169.254.1.1")).toBe("private");
    expect(classifyIp("::1")).toBe("private");
    expect(classifyIp("2001:db8::1")).toBe("public");
    expect(classifyIp(undefined)).toBe("unknown");
  });
});

describe("rate limit config", () => {
  it("reads non-negative integer limits from env", () => {
    expect(envLimit("L", 10, {} as NodeJS.ProcessEnv)).toBe(10);
    expect(envLimit("L", 10, { L: "25" } as NodeJS.ProcessEnv)).toBe(25);
    expect(envLimit("L", 10, { L: "0" } as NodeJS.ProcessEnv)).toBe(0);
    expect(envLimit("L", 10, { L: "-1" } as NodeJS.ProcessEnv)).toBe(10);
    expect(envLimit("L", 10, { L: "abc" } as NodeJS.ProcessEnv)).toBe(10);
  });

  it("trusts one proxy hop by default (Cloud Run)", () => {
    expect(resolveTrustProxy({} as NodeJS.ProcessEnv)).toBe(1);
    expect(resolveTrustProxy({ TRUST_PROXY: "2" } as NodeJS.ProcessEnv)).toBe(2);
    expect(resolveTrustProxy({ TRUST_PROXY: "0" } as NodeJS.ProcessEnv)).toBe(false);
    expect(resolveTrustProxy({ TRUST_PROXY: "false" } as NodeJS.ProcessEnv)).toBe(false);
    expect(resolveTrustProxy({ TRUST_PROXY: "junk" } as NodeJS.ProcessEnv)).toBe(1);
  });
});

describe("rate limits in the real app", () => {
  const saved = process.env.RATE_LIMIT_QUOTE_PER_MIN;

  afterEach(() => {
    if (saved === undefined) delete process.env.RATE_LIMIT_QUOTE_PER_MIN;
    else process.env.RATE_LIMIT_QUOTE_PER_MIN = saved;
  });

  it("limits /relayer/quote before validating the body", async () => {
    process.env.RATE_LIMIT_QUOTE_PER_MIN = "2";
    const app = await createApp();
    const send = () => request(app).post("/relayer/quote").set("X-Forwarded-For", "192.0.2.50").send({});
    expect((await send()).status).toBe(400);
    expect((await send()).status).toBe(400);
    const blocked = await send();
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe(ErrorCode.RATE_LIMITED);
  });

  it("gives each client IP behind the proxy its own quota", async () => {
    process.env.RATE_LIMIT_QUOTE_PER_MIN = "1";
    const app = await createApp();
    const send = (ip: string) => request(app).post("/relayer/quote").set("X-Forwarded-For", ip).send({});
    expect((await send("192.0.2.60")).status).toBe(400);
    expect((await send("192.0.2.60")).status).toBe(429);
    expect((await send("192.0.2.61")).status).toBe(400);
  });
});

/** Real handleRequest; validation stubbed, proof result controlled per test. */
class TestRelayer extends PrivacyPoolRelayer {
  proofValid = true;
  constructor(sdk: Partial<SdkProviderInterface>, database: RelayerDatabase) {
    super();
    this.sdkProvider = sdk as SdkProviderInterface;
    this.db = database;
  }
  protected override async validateWithdrawal() {}
  protected override async verifyProof() {
    return this.proofValid;
  }
}

function payload(nullifier: bigint): WithdrawalPayload {
  return {
    withdrawal: { processooor: "0x0000000000000000000000000000000000000001", data: "0x" },
    proof: { proof: {} as never, publicSignals: ["0", nullifier.toString(), "1", "0", "0", "0", "0", "0"] as never },
    scope: 1n,
  } as WithdrawalPayload;
}

describe("request storage", () => {
  let database: SqliteDatabase;

  beforeEach(async () => {
    database = new SqliteDatabase();
    (database as unknown as { dbPath: string }).dbPath = ":memory:";
    await database.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not store a request whose proof fails", async () => {
    const create = vi.spyOn(database, "createNewRequest");
    const fail = vi.spyOn(database, "updateFailedRequest");
    const relayer = new TestRelayer({ broadcastWithdrawal: vi.fn() }, database);
    relayer.proofValid = false;

    const result = await relayer.handleRequest(payload(1n), 31337 as ChainId);

    expect(result.success).toBe(false);
    expect(result.error).toContain(ZkError.invalidProof().code);
    expect(create).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });

  it("stores a request with a valid proof and records its failure", async () => {
    const create = vi.spyOn(database, "createNewRequest");
    const fail = vi.spyOn(database, "updateFailedRequest");
    const relayer = new TestRelayer(
      { broadcastWithdrawal: vi.fn().mockRejectedValue(new Error("rpc down")) },
      database,
    );

    const result = await relayer.handleRequest(payload(2n), 31337 as ChainId);

    expect(result.success).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledTimes(1);
  });
});

describe("retention", () => {
  it("prunes requests and revert records older than the cutoff", async () => {
    const database = new SqliteDatabase();
    (database as unknown as { dbPath: string }).dbPath = ":memory:";
    await database.init();

    await database.createNewRequest("old", 1_000, payload(3n));
    await database.createNewRequest("new", 9_000, payload(4n));
    await database.recordRelayRevert(1, "5", 1_000);
    await database.recordRelayRevert(1, "5", 9_000);

    expect(await database.pruneOlderThan(5_000)).toEqual({ requests: 1, reverts: 1 });
    expect(await database.countRelayReverts(1, "5", 0)).toBe(1);
    expect(await database.pruneOlderThan(5_000)).toEqual({ requests: 0, reverts: 0 });
  });

  it("uses a retention of at least one day", () => {
    expect(resolveRetentionDays({} as NodeJS.ProcessEnv)).toBe(30);
    expect(resolveRetentionDays({ REQUEST_RETENTION_DAYS: "7" } as NodeJS.ProcessEnv)).toBe(7);
    expect(resolveRetentionDays({ REQUEST_RETENTION_DAYS: "0" } as NodeJS.ProcessEnv)).toBe(1);
    expect(resolveRetentionDays({ REQUEST_RETENTION_DAYS: "nope" } as NodeJS.ProcessEnv)).toBe(30);
  });

  it("prunes with the retention cutoff and survives a DB error", async () => {
    const prune = vi.fn().mockResolvedValue({ requests: 0, reverts: 0 });
    await pruneDatabase({ pruneOlderThan: prune } as unknown as RelayerDatabase, 2, 10 * 86_400_000);
    expect(prune).toHaveBeenCalledWith(8 * 86_400_000);

    const broken = vi.fn().mockRejectedValue(new Error("locked"));
    await expect(pruneDatabase({ pruneOlderThan: broken } as unknown as RelayerDatabase, 2)).resolves.toBeUndefined();
  });
});
