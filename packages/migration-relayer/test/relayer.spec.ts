import { describe, expect, it, vi } from "vitest";
import {
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  type Hash,
} from "viem";
import {
  classifySimulationError,
  isRevert,
  MigrationRelayer,
  RequestTooLarge,
  StatusUnavailable,
  UnsupportedChain,
} from "../src/relayer.js";
import { InvalidCalldata } from "../src/validator.js";
import { loadConfig } from "../src/config.js";
import { MIGRATION_MULTICALL_ADDRESS } from "../src/config.js";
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
  to: MIGRATION_MULTICALL_ADDRESS,
  callData: batch([{ target: POOL, callData: withdrawCall(0n, BigInt(txId)) }]),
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
      sendRawTransaction: async () => {
        throw new Error(
          "HTTP request failed. URL: https://opt-mainnet.example/v2/SECRETKEY",
        );
      },
    });
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(1)]);
    expect(JSON.stringify(res)).not.toContain("SECRETKEY");
    expect(res.errors["1"]).toBe("network unavailable, try again");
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

  it("tells an RPC failure apart from a revert", async () => {
    const { client, sent } = fakeClient({
      estimateGas: async () => {
        throw new Error("HTTP request failed. Status: 429");
      },
    });
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toBe("network unavailable, try again");
    expect(sent).toHaveLength(0);
  });

  it("does not count a broadcast the node refused against the budget", async () => {
    const fc = fakeClient();
    let fail = 2;
    fc.client.sendRawTransaction = async (signed) => {
      if (fail > 0) {
        fail -= 1;
        throw new Error("rejected: invalid transaction");
      }
      return fc.broadcast(signed);
    };
    const relayer = new MigrationRelayer(
      config({}, { maxCallsPerHour: 1 }),
      () => fc.client,
    );
    const res = await relayer.migrate([good(1), good(2), good(3)]);
    expect(res.failed).toEqual(["1", "2"]);
    expect(res.success).toEqual(["3"]);
  });

  it("offers 2x the base fee so a short spike does not strand the tx, within the cap", async () => {
    const fc = fakeClient();
    const signed: bigint[] = [];
    const sign = fc.client.signTransaction;
    fc.client.signTransaction = async (args) => {
      signed.push(args.maxFeePerGas);
      return sign(args);
    };
    await new MigrationRelayer(config(), () => fc.client).migrate([good(1)]);
    expect(signed[0]).toBe(3_001_000_000n); // 2 * 1.5 gwei + tip, above the 2 gwei estimate
    const capped = new MigrationRelayer(
      config({}, { maxFeePerGasWei: 2_500_000_000n }),
      () => fc.client,
    );
    await capped.migrate([good(2)]);
    expect(signed[1]).toBe(2_500_000_000n);
  });

  it("counts withdraw calls, not transactions, against the budget", async () => {
    const fc = fakeClient();
    const relayer = new MigrationRelayer(
      config({}, { maxCallsPerHour: 3 }),
      () => fc.client,
    );
    expect((await relayer.migrate([good(9)])).success).toEqual(["9"]); // 1 of 3 used
    const three = {
      ...good(1),
      callData: batch(
        [1n, 2n, 3n].map((s) => ({
          target: POOL,
          callData: withdrawCall(0n, s),
        })),
      ),
    };
    const res = await relayer.migrate([three]); // 1 + 3 > 3
    expect(res.errors["1"]).toMatch(/busy/);
    expect(fc.sent).toHaveLength(1);
  });

  it("does not hand back a remembered hash that reverted on chain", async () => {
    const fc = fakeClient();
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const first = await relayer.migrate([good(1)]);
    const reverted = first.tracking["1"]?.supertxHash;
    fc.client.getReceiptStatus = async (h) =>
      h === reverted ? "reverted" : null;
    fc.client.estimateGas = async () => {
      throw new Error("execution reverted: NullifierAlreadySpent");
    };
    const retry = await relayer.migrate([good(1)]);
    expect(retry.success).toEqual([]);
    expect(retry.errors["1"]).toBe("simulation reverted");
  });

  it("raises the tip to minPriorityFeeGwei, within the max fee", async () => {
    const fc = fakeClient(); // estimate tip 0.001 gwei, base 1.5 gwei
    const signed: { max: bigint; tip: bigint }[] = [];
    const sign = fc.client.signTransaction;
    fc.client.signTransaction = async (args) => {
      signed.push({ max: args.maxFeePerGas, tip: args.maxPriorityFeePerGas });
      return sign(args);
    };
    await new MigrationRelayer(
      config({}, { minPriorityFeeWei: 30_000_000n }),
      () => fc.client,
    ).migrate([good(1)]);
    expect(signed[0]).toEqual({ tip: 30_000_000n, max: 3_030_000_000n });
    // A cap below the tip pulls the tip down with it.
    await new MigrationRelayer(
      config(
        {},
        { minPriorityFeeWei: 30_000_000n, maxFeePerGasWei: 2_000_000_000n },
      ),
      () => fc.client,
    ).migrate([good(2)]);
    expect(signed[1]?.max).toBe(2_000_000_000n);
    expect(signed[1]!.tip <= signed[1]!.max).toBe(true);
  });

  it("refuses to queue behind a backlog of unmined sends", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fc = fakeClient();
    fc.state.nonce = 5;
    fc.state.unmined = 3; // three earlier sends stuck in a fee spike
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toMatch(/busy/);
    expect(fc.sent).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("STUCK_TXS"));
    warn.mockRestore();
  });

  it("caps sends per chain per hour, so a looping caller cannot drain the key", async () => {
    let t = 1_000_000;
    const { client, sent } = fakeClient();
    const relayer = new MigrationRelayer(
      config({}, { maxCallsPerHour: 2 }),
      () => client,
      () => t,
    );
    const res = await relayer.migrate([good(1), good(2), good(3)]);
    expect(res.success).toEqual(["1", "2"]);
    expect(res.errors["3"]).toMatch(/busy/);
    expect(sent).toHaveLength(2);

    t += 60 * 60 * 1000 + 1; // an hour later the budget is back
    expect((await relayer.migrate([good(4)])).success).toEqual(["4"]);
  });

  it("returns the earlier hash when a timed-out client retries the same batch", async () => {
    const { client, sent } = fakeClient();
    const relayer = new MigrationRelayer(config(), () => client);
    const first = await relayer.migrate([good(1)]);
    const retry = await relayer.migrate([good(1)]);
    expect(retry.tracking["1"]).toEqual(first.tracking["1"]);
    expect(sent).toHaveLength(1);
  });

  it("reads the nonce from the chain for every send, so a failed send leaves no gap", async () => {
    let fail = true;
    const fc = fakeClient();
    fc.client.sendRawTransaction = async (signed) => {
      if (fail) {
        fail = false;
        throw new Error("insufficient funds for gas * price + value");
      }
      return fc.broadcast(signed);
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1), good(2)]);
    expect(res.failed).toEqual(["1"]);
    expect(res.success).toEqual(["2"]);
    expect(fc.sent.map((s) => s.nonce)).toEqual([0]); // not 1
  });

  it("reports an empty sender as such, not as the user's failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = fakeClient({
      sendRawTransaction: async () => {
        throw new Error("insufficient funds for gas * price + value");
      },
    });
    const relayer = new MigrationRelayer(config(), () => client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toMatch(/out of gas funds/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("OUT_OF_FUNDS"));
    warn.mockRestore();
  });

  it("retries once with a fresh nonce when another instance took it", async () => {
    let collide = true;
    const fc = fakeClient();
    fc.client.sendRawTransaction = async (signed) => {
      if (collide) {
        collide = false;
        fc.state.nonce += 1; // the other instance's tx landed
        throw new Error("nonce too low");
      }
      return fc.broadcast(signed);
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.success).toEqual(["1"]);
    expect(fc.sent.map((s) => s.nonce)).toEqual([1]);
  });

  it('treats "already known" for our own tx as sent, without a second send', async () => {
    const fc = fakeClient();
    fc.client.sendRawTransaction = async (signed) => {
      await fc.broadcast(signed); // the node took it
      throw new Error("already known"); // but the answer we got was an error
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.success).toEqual(["1"]);
    expect(fc.sent).toHaveLength(1);
    expect(fc.known.has(res.tracking["1"]?.supertxHash as Hash)).toBe(true);
  });

  it("a broadcast that timed out but landed is a success, and a retry gets its hash", async () => {
    const fc = fakeClient();
    let first = true;
    fc.client.sendRawTransaction = async (signed) => {
      const h = await fc.broadcast(signed);
      if (first) {
        first = false;
        throw new Error("The request took too long to respond.");
      }
      return h;
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.success).toEqual(["1"]);
    const retry = await relayer.migrate([good(1)]);
    expect(retry.tracking["1"]).toEqual(res.tracking["1"]);
    expect(fc.sent).toHaveLength(1);
  });

  it("keeps the hash after a broadcast with no answer, so a retry finds the tx once it shows up", async () => {
    const fc = fakeClient();
    let hidden: Hash | undefined;
    fc.client.sendRawTransaction = async (signed) => {
      hidden = await fc.broadcast(signed);
      fc.known.delete(hidden); // the backend we query has not seen it yet
      throw new HttpRequestError({ url: "https://rpc.invalid", status: 504 });
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toBe("network unavailable, try again");
    fc.known.add(hidden as Hash); // now it shows up
    const retry = await relayer.migrate([good(1)]);
    expect(retry.success).toEqual(["1"]);
    expect(retry.tracking["1"]?.supertxHash).toBe(hidden);
    expect(fc.sent).toHaveLength(1);
  });

  it("a batch the node refuses for size is reported as such, not as a network blip", async () => {
    const fc = fakeClient();
    fc.client.sendRawTransaction = async () => {
      throw new Error("exceeds block gas limit");
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toMatch(/too large for one transaction/);
  });

  it("refuses a batch estimated far above what a migration costs", async () => {
    const fc = fakeClient({ estimateGas: async () => 4_000_000n });
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toMatch(/more gas than a migration/);
    expect(fc.sent).toHaveLength(0);
  });

  it("a broadcast with no answer that did reach the node reserves its nonce", async () => {
    const fc = fakeClient();
    let first = true;
    fc.client.sendRawTransaction = async (signed) => {
      if (first) {
        first = false;
        await fc.broadcast(signed); // the node took it
        fc.state.nonce = 0; // but the pending count we read lags
        throw new HttpRequestError({ url: "https://rpc.invalid", status: 504 });
      }
      return fc.broadcast(signed);
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1), good(2)]);
    // The first is seen on chain, so it is reported sent; the second does
    // not reuse its nonce even though the pending count lagged.
    expect(res.success).toEqual(["1", "2"]);
    expect(fc.sent.map((s) => s.nonce)).toEqual([0, 1]);
  });

  it("does not build on a nonce whose broadcast never reached the node", async () => {
    const fc = fakeClient();
    let first = true;
    fc.client.sendRawTransaction = async (signed) => {
      if (first) {
        first = false; // timed out, and the node never got it
        throw new HttpRequestError({ url: "https://rpc.invalid", status: 504 });
      }
      return fc.broadcast(signed);
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    await relayer.migrate([good(1)]);
    await relayer.migrate([good(2)]); // another user, seconds later
    expect(fc.sent.map((s) => s.nonce)).toEqual([0]); // no gap at 0
  });

  it("keeps a remembered hash when the RPC cannot be asked about it", async () => {
    const fc = fakeClient();
    const relayer = new MigrationRelayer(config(), () => fc.client);
    await relayer.migrate([good(1)]);
    fc.client.getReceiptStatus = async () => {
      throw new HttpRequestError({ url: "https://rpc.invalid", status: 429 });
    };
    const retry = await relayer.migrate([good(1)]);
    expect(retry.errors["1"]).toBe("network unavailable, try again");
    expect(fc.sent).toHaveLength(1); // nothing resent
    fc.client.getReceiptStatus = async () => null; // RPC back, tx pending
    const again = await relayer.migrate([good(1)]);
    expect(again.success).toEqual(["1"]);
    expect(fc.sent).toHaveLength(1);
  });

  it("a remembered hash that never reached the chain is forgotten and the batch is sent", async () => {
    const fc = fakeClient();
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const first = await relayer.migrate([good(1)]);
    fc.known.clear(); // dropped from the mempool
    fc.state.nonce = 0;
    const retry = await relayer.migrate([good(1)]);
    expect(retry.success).toEqual(["1"]);
    expect(fc.sent).toHaveLength(2);
    expect(first.tracking["1"]).toEqual(retry.tracking["1"]); // same nonce, same signed tx
  });

  it("serializes concurrent requests on one chain so they never share a nonce", async () => {
    const fc = fakeClient();
    fc.client.sendRawTransaction = async (signed) => {
      await new Promise((r) => setTimeout(r, 5));
      return fc.broadcast(signed);
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    await Promise.all([
      relayer.migrate([good(1)]),
      relayer.migrate([good(2)]),
      relayer.migrate([good(3)]),
    ]);
    expect(fc.sent.map((s) => s.nonce)).toEqual([0, 1, 2]);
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

  it("says it does not know, rather than PENDING, when the RPC is down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const down = new MigrationRelayer(
      config(),
      () =>
        fakeClient({
          getReceiptStatus: async () => {
            throw new Error("HTTP request failed. Status: 503");
          },
        }).client,
    );
    await expect(down.status(hash)).rejects.toThrow(StatusUnavailable);
    warn.mockRestore();
  });
});

describe("classifySimulationError", () => {
  const url = "https://rpc.invalid/key";
  it("a node that answered with an error evaluated the call: revert", () => {
    const nodeError = new RpcRequestError({
      body: {},
      url,
      error: { code: -32003, message: "EVM error InvalidFEOpcode" },
    });
    expect(classifySimulationError(nodeError)).toBe("revert");
    expect(isRevert(new Error("execution reverted: InvalidProof"))).toBe(true);
  });

  it("no answer, an HTTP error or rate limiting: network", () => {
    expect(
      classifySimulationError(new HttpRequestError({ url, status: 429 })),
    ).toBe("network");
    expect(classifySimulationError(new TimeoutError({ body: {}, url }))).toBe(
      "network",
    );
    expect(
      classifySimulationError(new Error("HTTP request failed. Status: 429")),
    ).toBe("network");
  });

  it("our own empty balance is not the user's fault", () => {
    const nodeError = new RpcRequestError({
      body: {},
      url,
      error: {
        code: -32000,
        message: "insufficient funds for gas * price + value",
      },
    });
    expect(classifySimulationError(nodeError)).toBe("funds");
  });
});

describe("node errors that are not reverts", () => {
  it("header not found / internal error: network, not revert", () => {
    const err = (message: string, code: number) =>
      new RpcRequestError({
        body: {},
        url: "https://rpc.invalid",
        error: { code, message },
      });
    expect(classifySimulationError(err("header not found", -32000))).toBe(
      "network",
    );
    expect(classifySimulationError(err("missing trie node abc", -32000))).toBe(
      "network",
    );
    expect(classifySimulationError(err("internal error", -32603))).toBe(
      "network",
    );
    expect(classifySimulationError(err("execution reverted", 3))).toBe(
      "revert",
    );
  });
});

describe("errors after the first simulation", () => {
  it("a re-simulation that reverts after a nonce collision says so", async () => {
    const fc = fakeClient();
    let calls = 0;
    fc.client.estimateGas = async () => {
      calls += 1;
      if (calls > 1)
        throw new Error("execution reverted: NullifierAlreadySpent");
      return 100_000n;
    };
    fc.client.sendRawTransaction = async () => {
      throw new Error("nonce too low");
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toBe("simulation reverted");
  });

  it("a nonce read that times out says retry", async () => {
    const fc = fakeClient();
    fc.client.getLatestNonce = async () => {
      throw new HttpRequestError({ url: "https://rpc.invalid", status: 504 });
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.errors["1"]).toBe("network unavailable, try again");
  });
});

describe("already known", () => {
  it("counts our own tx as sent even before the queried backend shows it", async () => {
    const fc = fakeClient();
    let h: Hash | undefined;
    fc.client.sendRawTransaction = async (signed) => {
      h = await fc.broadcast(signed);
      fc.known.delete(h); // load-balanced: this backend has not seen it
      throw new Error("already known");
    };
    const relayer = new MigrationRelayer(config(), () => fc.client);
    const res = await relayer.migrate([good(1)]);
    expect(res.success).toEqual(["1"]);
    expect(res.tracking["1"]?.supertxHash).toBe(h);
    expect(fc.sent).toHaveLength(1);
  });
});

describe("what the v1 site actually sends (Zeeshan's review)", () => {
  it("defaults to the site's payable-fallback Multicall3", () => {
    expect(MIGRATION_MULTICALL_ADDRESS).toBe(
      "0x35C06897600d29587515C526e523984e176Bf747",
    );
    const c = loadConfig({
      RELAYER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      CHAIN_CONFIGS: JSON.stringify({
        "1": { rpcUrl: "https://rpc.invalid", allowedPools: [POOL] },
      }),
    });
    expect(c.chains.get(1)?.multicallAddress).toBe(MIGRATION_MULTICALL_ADDRESS);
    expect(c.maxCallsPerBatch).toBe(100);
    expect(c.chains.get(1)?.maxCallsPerHour).toBe(300);
  });

  it("accepts one batch with every note a user has on a chain (21+ calls)", async () => {
    const fc = fakeClient();
    const relayer = new MigrationRelayer(
      config({ maxCallsPerBatch: 100 }, { maxCallsPerHour: 10 }),
      () => fc.client,
    );
    const big = {
      ...good(1),
      callData: batch(
        Array.from({ length: 25 }, (_, i) => ({
          target: POOL,
          callData: withdrawCall(0n, BigInt(i + 1)),
        })),
      ),
    };
    // Larger than the whole hourly budget, but the hour is unused: it goes.
    const res = await relayer.migrate([big]);
    expect(res.success).toEqual(["1"]);
    // The next batch waits for the budget.
    expect((await relayer.migrate([good(2)])).errors["2"]).toMatch(/busy/);
  });

  it("does not reuse a nonce when the RPC's pending count lags behind a send", async () => {
    const fc = fakeClient();
    const relayer = new MigrationRelayer(config(), () => fc.client);
    await relayer.migrate([good(1)]);
    fc.state.nonce = 0; // a different backend that has not seen it yet
    fc.known.clear();
    fc.client.isKnownTransaction = async () => true; // but it is in flight
    await relayer.migrate([good(2)]);
    expect(fc.sent.map((s) => s.nonce)).toEqual([0, 1]);
  });
});
