import { describe, expect, it, vi } from "vitest";
import type { Hash } from "viem";
import {
  MigrationRelayer,
  RequestTooLarge,
  UnsupportedChain,
} from "../src/relayer.js";
import { InvalidCalldata } from "../src/validator.js";
import { MULTICALL3_ADDRESS } from "../src/config.js";
import {
  batch,
  config,
  fakeClient,
  OTHER,
  POOL,
  withdrawCall,
} from "./helpers.js";

const good = (txId: number) => ({
  txId,
  chainId: 10,
  to: MULTICALL3_ADDRESS,
  callData: batch([{ target: POOL, callData: withdrawCall() }]),
});

describe("MigrationRelayer.migrate", () => {
  it("sends each valid batch and returns the shape the v1 site expects", async () => {
    const { client, sent } = fakeClient();
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(1), good(2)]);

    expect(res.success).toEqual(["1", "2"]);
    expect(res.failed).toEqual([]);
    expect(Object.keys(res.tracking)).toEqual(["1", "2"]);
    expect(res.tracking["1"]?.supertxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.gas).toBe(120_000n); // 20% over the estimate
  });

  it("refuses the whole request if any batch is malformed, before sending anything", async () => {
    const { client, sent } = fakeClient();
    const relayer = new MigrationRelayer(config(), () => client);
    const bad = {
      ...good(2),
      callData: batch([{ target: OTHER, callData: withdrawCall() }]),
    };
    await expect(relayer.migrate([good(1), bad])).rejects.toThrow(
      InvalidCalldata,
    );
    expect(sent).toHaveLength(0);
  });

  it("refuses unknown chains and too many batches", async () => {
    const { client } = fakeClient();
    const relayer = new MigrationRelayer(
      config({ maxBatchesPerRequest: 1 }),
      () => client,
    );
    await expect(relayer.migrate([{ ...good(1), chainId: 1 }])).rejects.toThrow(
      UnsupportedChain,
    );
    await expect(relayer.migrate([good(1), good(2)])).rejects.toThrow(
      RequestTooLarge,
    );
  });

  it("does not broadcast a batch whose simulation reverts", async () => {
    const { client, sent } = fakeClient({
      estimateGas: async () => {
        throw new Error("execution reverted: InvalidProof");
      },
    });
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(7)]);
    expect(res).toMatchObject({
      success: [],
      failed: ["7"],
      errors: { "7": "simulation reverted" },
    });
    expect(sent).toHaveLength(0);
  });

  it("waits out a gas spike above the configured cap", async () => {
    const { client, sent } = fakeClient();
    const relayer = new MigrationRelayer(
      config({}, { maxFeePerGasWei: 1_000_000_000n }),
      () => client,
    );
    const res = await relayer.migrate([good(1)]);
    expect(res.failed).toEqual(["1"]);
    expect(res.errors["1"]).toMatch(/cap/);
    expect(sent).toHaveLength(0);
  });

  it("never returns or logs the RPC URL from a send error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client } = fakeClient({
      sendTransaction: async () => {
        throw new Error(
          "HTTP request failed. URL: https://opt-mainnet.example/v2/SECRETKEY",
        );
      },
    });
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(1)]);
    expect(JSON.stringify(res)).not.toContain("SECRETKEY");
    expect(res.errors["1"]).toBe("send failed");
    const logged = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).not.toContain("SECRETKEY");
    expect(logged).toContain("<url>");
    err.mockRestore();
  });

  it("logs neither the txId nor the hash it broadcast", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { client } = fakeClient();
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(4242)]);
    const logged = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).not.toContain("4242");
    expect(logged).not.toContain(res.tracking["4242"]?.supertxHash as string);
    log.mockRestore();
  });

  it("warns when the sender runs low", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = fakeClient({ getBalance: async () => 1n });
    const relayer = new MigrationRelayer(
      config({}, { minBalanceWei: 10n }),
      () => client,
    );
    await relayer.migrate([good(1)]);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("LOW_BALANCE")),
    );
    warn.mockRestore();
  });
});

describe("MigrationRelayer.status", () => {
  const hash = `0x${"ab".repeat(32)}` as Hash;

  it("maps receipts to the site's terminal states", async () => {
    const ok = new MigrationRelayer(
      config(),
      () => fakeClient({ getReceiptStatus: async () => "success" }).client,
    );
    expect(await ok.status(hash)).toEqual({
      status: "MINED_SUCCESS",
      error: null,
      txHash: hash,
    });
    const bad = new MigrationRelayer(
      config(),
      () => fakeClient({ getReceiptStatus: async () => "reverted" }).client,
    );
    expect((await bad.status(hash)).status).toBe("FAILED");
  });

  it("reports MINING while the tx is known but unmined, PENDING when unseen", async () => {
    const mining = new MigrationRelayer(
      config(),
      () => fakeClient({ isKnownTransaction: async () => true }).client,
    );
    expect((await mining.status(hash)).status).toBe("MINING");
    const unseen = new MigrationRelayer(config(), () => fakeClient().client);
    expect(await unseen.status(hash)).toEqual({
      status: "PENDING",
      error: null,
      txHash: null,
    });
  });
});
