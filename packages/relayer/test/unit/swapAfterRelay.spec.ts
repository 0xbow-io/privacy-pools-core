import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { Hex, TransactionReceipt } from "viem";
import { BlockchainError, ErrorCode } from "../../src/exceptions/base.exception.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { SqliteDatabase } from "../../src/providers/sqlite.provider.js";
import { PrivacyPoolRelayer } from "../../src/services/privacyPoolRelayer.service.js";
import { ChainId } from "../../src/types.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";

const CHAIN_ID = 1 as ChainId; // has a wrapped native token configured
const RELAY_HASH = "0x00000000000000000000000000000000000000000000000000000000000000aa" as Hex;
const SWAP_HASH = "0x00000000000000000000000000000000000000000000000000000000000000bb" as Hex;

function payload(nullifier: bigint): WithdrawalPayload {
  return {
    withdrawal: { processooor: "0x0000000000000000000000000000000000000001", data: "0x" },
    proof: { proof: {} as never, publicSignals: ["0", nullifier.toString(), "1", "0", "0", "0", "0", "0"] as never },
    scope: 1n,
    feeCommitment: { extraGas: true } as never,
  } as WithdrawalPayload;
}

/** Real handleRequest; validation, proof and the swap itself are stubbed. */
class TestRelayer extends PrivacyPoolRelayer {
  swap = vi.fn<() => Promise<Hex>>();
  constructor(database: SqliteDatabase) {
    super();
    this.sdkProvider = {
      broadcastWithdrawal: vi.fn().mockResolvedValue({
        hash: RELAY_HASH,
        receipt: { status: "success", logs: [], transactionHash: RELAY_HASH } as unknown as TransactionReceipt,
      }),
    } as unknown as SdkProviderInterface;
    this.db = database;
  }
  protected override async validateWithdrawal() {}
  protected override async verifyProof() {
    return true;
  }
  override async swapForNativeAndFund() {
    return this.swap();
  }
}

describe("extra-gas swap after a successful relay", () => {
  let database: SqliteDatabase;

  beforeEach(async () => {
    database = new SqliteDatabase();
    (database as unknown as { dbPath: string }).dbPath = ":memory:";
    await database.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns both hashes when the swap succeeds", async () => {
    const relayer = new TestRelayer(database);
    relayer.swap.mockResolvedValue(SWAP_HASH);

    const result = await relayer.handleRequest(payload(1n), CHAIN_ID);

    expect(result).toMatchObject({ success: true, txHash: RELAY_HASH, txSwap: SWAP_HASH });
    expect(result.swapError).toBeUndefined();
  });

  it("reports the relay as successful when only the swap fails", async () => {
    const broadcasted = vi.spyOn(database, "updateBroadcastedRequest");
    const failed = vi.spyOn(database, "updateFailedRequest");
    const relayer = new TestRelayer(database);
    relayer.swap.mockRejectedValue(BlockchainError.txReverted({ step: "swap" }));

    const result = await relayer.handleRequest(payload(2n), CHAIN_ID);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe(RELAY_HASH);
    expect(result.txSwap).toBeUndefined();
    expect(result.swapError).toContain(ErrorCode.TRANSACTION_REVERTED);
    expect(result.error).toBeUndefined();
    expect(broadcasted).toHaveBeenCalledWith(expect.any(String), RELAY_HASH);
    expect(failed).not.toHaveBeenCalled();
  });

  it("keeps RPC URLs out of the swap error", async () => {
    const relayer = new TestRelayer(database);
    relayer.swap.mockRejectedValue(new Error("fetch failed: https://eth.example/v2/SECRET_KEY_123"));

    const result = await relayer.handleRequest(payload(3n), CHAIN_ID);

    expect(result.success).toBe(true);
    expect(result.swapError).toBeDefined();
    expect(result.swapError).not.toContain("SECRET_KEY_123");
  });

  it("records the relay hash before attempting the swap", async () => {
    const order: string[] = [];
    vi.spyOn(database, "updateBroadcastedRequest").mockImplementation(async () => {
      order.push("record");
    });
    const relayer = new TestRelayer(database);
    relayer.swap.mockImplementation(async () => {
      order.push("swap");
      return SWAP_HASH;
    });

    await relayer.handleRequest(payload(4n), CHAIN_ID);

    expect(order).toEqual(["record", "swap"]);
  });

  it("still reports success when recording the relay fails", async () => {
    vi.spyOn(database, "updateBroadcastedRequest").mockRejectedValue(new Error("disk full"));
    const relayer = new TestRelayer(database);
    relayer.swap.mockResolvedValue(SWAP_HASH);

    const result = await relayer.handleRequest(payload(5n), CHAIN_ID);

    expect(result).toMatchObject({ success: true, txHash: RELAY_HASH, txSwap: SWAP_HASH });
  });
});
