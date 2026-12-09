import { describe, expect, it } from "vitest";
import { HttpRequestError } from "viem";
import { handle, MAX_BODY_BYTES } from "../src/http.js";
import { handler as lambdaHandler } from "../src/adapters/lambda.js";
import { fetchHandler } from "../src/adapters/web.js";
import { MigrationRelayer } from "../src/relayer.js";
import { loadConfig, MIGRATION_MULTICALL_ADDRESS } from "../src/config.js";
import {
  batch,
  config,
  fakeClient,
  POOL,
  TEST_KEY,
  withdrawCall,
} from "./helpers.js";

const relayer = () => new MigrationRelayer(config(), () => fakeClient().client);
const body = JSON.stringify([
  {
    txId: 1,
    chainId: 10,
    to: MIGRATION_MULTICALL_ADDRESS,
    callData: batch([{ target: POOL, callData: withdrawCall() }]),
  },
]);

describe("handle", () => {
  it("POST /migrate relays and answers 200", async () => {
    const res = await handle(
      { method: "POST", path: "/migrate", body },
      relayer,
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).success).toEqual(["1"]);
  });

  it("matches routes behind a platform prefix", async () => {
    const res = await handle(
      { method: "POST", path: "/api/migrate/", body },
      relayer,
    );
    expect(res.status).toBe(200);
  });

  it("answers 400 for bad JSON, a bad shape and invalid calldata", async () => {
    expect(
      (await handle({ method: "POST", path: "/migrate", body: "{" }, relayer))
        .status,
    ).toBe(400);
    expect(
      (await handle({ method: "POST", path: "/migrate", body: "[]" }, relayer))
        .status,
    ).toBe(400);
    const bad = JSON.stringify([
      {
        txId: 1,
        chainId: 10,
        to: MIGRATION_MULTICALL_ADDRESS,
        callData: "0x1234",
      },
    ]);
    expect(
      (await handle({ method: "POST", path: "/migrate", body: bad }, relayer))
        .status,
    ).toBe(400);
  });

  it("answers 413 for an oversized body", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    expect(
      (await handle({ method: "POST", path: "/migrate", body: big }, relayer))
        .status,
    ).toBe(413);
  });

  it("answers 502 when nothing could be sent", async () => {
    const failing = () =>
      new MigrationRelayer(
        config(),
        () =>
          fakeClient({
            estimateGas: async () => {
              throw new Error("reverted");
            },
          }).client,
      );
    expect(
      (await handle({ method: "POST", path: "/migrate", body }, failing))
        .status,
    ).toBe(502);
  });

  it("POST /migrate/status takes the hash in the body", async () => {
    const ok = await handle(
      {
        method: "POST",
        path: "/migrate/status",
        body: JSON.stringify({ hash: `0x${"cd".repeat(32)}` }),
      },
      relayer,
    );
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).status).toBe("PENDING");
    const bad = await handle(
      { method: "POST", path: "/migrate/status", body: '{"hash":"0x12"}' },
      relayer,
    );
    expect(bad.status).toBe(400);
  });

  it("GET /migrate/status/:hash validates the hash", async () => {
    expect(
      (
        await handle(
          { method: "GET", path: "/migrate/status/0x12", body: null },
          relayer,
        )
      ).status,
    ).toBe(400);
    const ok = await handle(
      {
        method: "GET",
        path: `/migrate/status/0x${"cd".repeat(32)}`,
        body: null,
      },
      relayer,
    );
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).status).toBe("PENDING");
  });

  it("405s wrong methods and 404s unknown paths", async () => {
    expect(
      (await handle({ method: "GET", path: "/migrate", body: null }, relayer))
        .status,
    ).toBe(405);
    expect(
      (await handle({ method: "GET", path: "/nope", body: null }, relayer))
        .status,
    ).toBe(404);
  });

  it("answers 500 without detail when the config is broken", async () => {
    const broken = () => {
      throw new Error("RELAYER_PRIVATE_KEY is missing or malformed");
    };
    const res = await handle(
      { method: "GET", path: "/health", body: null },
      broken,
    );
    expect(res.status).toBe(500);
    expect(res.body).not.toContain("PRIVATE_KEY");
  });
});

describe("adapters", () => {
  const env = {
    RELAYER_PRIVATE_KEY: TEST_KEY,
    CHAIN_CONFIGS: JSON.stringify({
      "10": { rpcUrl: "https://rpc.invalid", allowedPools: [POOL] },
    }),
  };

  it("lambda: decodes base64 bodies and maps the response", async () => {
    Object.assign(process.env, env);
    const res = await lambdaHandler({
      rawPath: "/migrate",
      body: Buffer.from("{").toString("base64"),
      isBase64Encoded: true,
      requestContext: { http: { method: "POST" } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("not valid JSON");
  });

  it("web: GET /health answers with the sender address", async () => {
    Object.assign(process.env, env);
    const res = await fetchHandler(
      new Request("https://relayer.example/health"),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { address: string }).address).toMatch(
      /^0x[0-9a-fA-F]{40}$/,
    );
  });
});

describe("loadConfig", () => {
  it("accepts tiny decimals that JS would print in exponent form", () => {
    const c = loadConfig({
      RELAYER_PRIVATE_KEY: TEST_KEY,
      CHAIN_CONFIGS: JSON.stringify({
        "10": {
          rpcUrl: "https://rpc.invalid",
          allowedPools: [POOL],
          minPriorityFeeGwei: 0.0000001,
          minBalanceEth: 1e-7,
        },
      }),
    });
    expect(c.chains.get(10)?.minPriorityFeeWei).toBe(100n);
    expect(c.chains.get(10)?.minBalanceWei).toBe(100_000_000_000n);
  });

  it("reads chains, defaults Multicall3 and converts caps", () => {
    const c = loadConfig({
      RELAYER_PRIVATE_KEY: TEST_KEY,
      CHAIN_CONFIGS: JSON.stringify({
        "10": {
          rpcUrl: "https://rpc.invalid",
          allowedPools: [POOL.toLowerCase()],
          maxFeePerGasGwei: 1.5,
          minBalanceEth: 0.01,
        },
      }),
    });
    const op = c.chains.get(10);
    expect(op?.multicallAddress).toBe(MIGRATION_MULTICALL_ADDRESS);
    expect(op?.allowedPools).toEqual([POOL]);
    expect(op?.maxFeePerGasWei).toBe(1_500_000_000n);
    expect(op?.minBalanceWei).toBe(10_000_000_000_000_000n);
    expect(c.maxCallsPerBatch).toBe(100);
  });

  it("rejects a missing key, bad JSON and an empty pool list without echoing the key", () => {
    expect(() => loadConfig({ CHAIN_CONFIGS: "{}" })).toThrow(
      "RELAYER_PRIVATE_KEY",
    );
    expect(() =>
      loadConfig({ RELAYER_PRIVATE_KEY: TEST_KEY, CHAIN_CONFIGS: "{" }),
    ).toThrow("not valid JSON");
    try {
      loadConfig({
        RELAYER_PRIVATE_KEY: TEST_KEY,
        CHAIN_CONFIGS: JSON.stringify({
          "10": { rpcUrl: "https://x.invalid", allowedPools: [] },
        }),
      });
    } catch (e) {
      expect((e as Error).message).toContain("allowedPools");
      expect((e as Error).message).not.toContain(TEST_KEY.slice(2, 20));
    }
  });
});

describe("redact", () => {
  it("drops request bodies, raw txs and calldata from viem errors", async () => {
    const { redact } = await import("../src/logger.js");
    const raw = `0x02f8${"ab".repeat(120)}`;
    const err = new HttpRequestError({
      url: "https://rpc.example/v2/SECRETKEY",
      body: { method: "eth_sendRawTransaction", params: [raw] },
      status: 504,
    });
    const out = redact(err);
    expect(out).not.toContain("SECRETKEY");
    expect(out).not.toContain(raw.slice(0, 40));
    expect(redact(new Error(`failed. data: ${raw}`))).not.toContain(
      raw.slice(0, 40),
    );
  });
});
