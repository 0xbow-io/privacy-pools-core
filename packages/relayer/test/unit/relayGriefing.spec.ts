import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { Address, Hex, TransactionReceipt } from "viem";
import { RelayerConfig } from "../../src/config/index.js";
import { BlockchainError, ErrorCode, WithdrawalValidationError } from "../../src/exceptions/base.exception.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { MAX_RELAY_GAS, RELAY_GAS_BUFFER_PCT, SdkProvider } from "../../src/providers/sdk.provider.js";
import { SqliteDatabase } from "../../src/providers/sqlite.provider.js";
import {
  MAX_RELAY_REVERTS,
  PrivacyPoolRelayer,
  RELAY_REVERT_WINDOW_MS,
} from "../../src/services/privacyPoolRelayer.service.js";
import { ChainId } from "../../src/types.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";
import { encodeWithdrawalData } from "../../src/utils.js";

const CHAIN_ID = 31337 as ChainId;
const TX_HASH = "0x00000000000000000000000000000000000000000000000000000000000000aa" as Hex;

async function payload(nullifier: bigint): Promise<WithdrawalPayload> {
  const entrypoint = await new RelayerConfig().chain(CHAIN_ID).entrypointAddress();
  return {
    withdrawal: {
      processooor: entrypoint,
      data: encodeWithdrawalData({
        recipient: "0x4444444444444444444444444444444444444444",
        feeRecipient: "0x5555555555555555555555555555555555555555",
        relayFeeBPS: 100n,
      }),
    },
    proof: {
      proof: {
        pi_a: ["1", "2", "1"],
        pi_b: [["1", "2"], ["3", "4"], ["1", "0"]],
        pi_c: ["5", "6", "1"],
        protocol: "groth16",
        curve: "bn128",
      } as never,
      publicSignals: ["0", nullifier.toString(), "1000", "0", "0", "0", "0", "0"] as never,
    },
    scope: 1n,
  } as WithdrawalPayload;
}

function receipt(status: "success" | "reverted"): TransactionReceipt {
  return { status, logs: [], transactionHash: TX_HASH, gasUsed: 1n, effectiveGasPrice: 1n } as unknown as TransactionReceipt;
}

describe("SdkProvider.broadcastWithdrawal gas limit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fakeSigner(estimate: bigint) {
    return {
      account: { address: "0x0000000000000000000000000000000000000009" as Address },
      estimateContractGas: vi.fn().mockResolvedValue(estimate),
      simulateContract: vi.fn(async (args: Record<string, unknown>) => ({ request: { ...args } })),
      writeContract: vi.fn().mockResolvedValue(TX_HASH),
      waitForTransactionReceipt: vi.fn().mockResolvedValue(receipt("success")),
    };
  }

  it("simulates and sends with the same buffered gas limit", async () => {
    const provider = new SdkProvider();
    const signer = fakeSigner(500_000n);
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);

    await provider.broadcastWithdrawal(await payload(1n), CHAIN_ID);

    const expected = 500_000n * RELAY_GAS_BUFFER_PCT / 100n;
    expect(signer.simulateContract.mock.calls[0]![0].gas).toBe(expected);
    expect(signer.writeContract.mock.calls[0]![0].gas).toBe(expected);
  });

  it("refuses a relay whose gas would exceed the cap, before simulating or sending", async () => {
    const provider = new SdkProvider();
    const signer = fakeSigner(MAX_RELAY_GAS); // buffered limit lands above the cap
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);

    const error = await provider.broadcastWithdrawal(await payload(2n), CHAIN_ID).catch((e) => e);

    expect(error).toBeInstanceOf(WithdrawalValidationError);
    expect(error.code).toBe(ErrorCode.RELAY_GAS_TOO_HIGH);
    expect(signer.simulateContract).not.toHaveBeenCalled();
    expect(signer.writeContract).not.toHaveBeenCalled();
  });
});

describe("SqliteDatabase relay reverts", () => {
  it("counts reverts per chain and nullifier within the window", async () => {
    const db = new SqliteDatabase();
    (db as unknown as { dbPath: string }).dbPath = ":memory:";
    await db.init();

    await db.recordRelayRevert(1, "42", 1_000);
    await db.recordRelayRevert(1, "42", 5_000);
    await db.recordRelayRevert(1, "43", 5_000);
    await db.recordRelayRevert(10, "42", 5_000);

    expect(await db.countRelayReverts(1, "42", 0)).toBe(2);
    expect(await db.countRelayReverts(1, "42", 2_000)).toBe(1);
    expect(await db.countRelayReverts(1, "43", 0)).toBe(1);
    expect(await db.countRelayReverts(10, "42", 0)).toBe(1);
    expect(await db.countRelayReverts(1, "99", 0)).toBe(0);
  });
});

/** Real handleRequest with a real in-memory SQLite; validation and proof check stubbed. */
class TestRelayer extends PrivacyPoolRelayer {
  database: SqliteDatabase;

  constructor(sdk: Partial<SdkProviderInterface>, database: SqliteDatabase) {
    super();
    this.sdkProvider = sdk as SdkProviderInterface;
    this.database = database;
    this.db = database;
  }

  protected override async validateWithdrawal() {}
  protected override async verifyProof() {
    return true;
  }
}

describe("handleRequest revert limit", () => {
  let database: SqliteDatabase;

  beforeEach(async () => {
    database = new SqliteDatabase();
    (database as unknown as { dbPath: string }).dbPath = ":memory:";
    await database.init();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("records a reverted relay and refuses the note after the limit", async () => {
    const broadcast = vi.fn().mockResolvedValue({ hash: TX_HASH, receipt: receipt("reverted") });
    const relayer = new TestRelayer({ broadcastWithdrawal: broadcast }, database);
    const request = await payload(77n);

    for (let i = 0; i < MAX_RELAY_REVERTS; i++) {
      const result = await relayer.handleRequest(request, CHAIN_ID);
      expect(result.success).toBe(false);
      expect(result.error).toContain(ErrorCode.TRANSACTION_REVERTED);
    }
    expect(await database.countRelayReverts(CHAIN_ID, "77", 0)).toBe(MAX_RELAY_REVERTS);

    const blocked = await relayer.handleRequest(request, CHAIN_ID);
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain(ErrorCode.RELAY_REVERT_LIMIT);
    expect(broadcast).toHaveBeenCalledTimes(MAX_RELAY_REVERTS);
  });

  it("counts a private-route drop toward the note's limit, with no swap", async () => {
    const broadcast = vi.fn().mockRejectedValue(BlockchainError.txNotIncluded({ hash: TX_HASH }));
    const relayer = new TestRelayer({ broadcastWithdrawal: broadcast }, database);
    const swap = vi.spyOn(relayer as never, "swapForNativeAndFund" as never);
    const request = await payload(78n);

    const result = await relayer.handleRequest(request, CHAIN_ID);
    expect(result.success).toBe(false);
    expect(result.error).toContain(ErrorCode.TRANSACTION_NOT_INCLUDED);
    expect(await database.countRelayReverts(CHAIN_ID, "78", 0)).toBe(1);
    expect(swap).not.toHaveBeenCalled();
  });

  it("does not block other notes", async () => {
    const reverting = vi.fn().mockResolvedValue({ hash: TX_HASH, receipt: receipt("reverted") });
    const relayer = new TestRelayer({ broadcastWithdrawal: reverting }, database);
    for (let i = 0; i < MAX_RELAY_REVERTS; i++) {
      await relayer.handleRequest(await payload(78n), CHAIN_ID);
    }

    const ok = new TestRelayer(
      { broadcastWithdrawal: vi.fn().mockResolvedValue({ hash: TX_HASH, receipt: receipt("success") }) },
      database,
    );
    const result = await ok.handleRequest(await payload(79n), CHAIN_ID);
    expect(result.success).toBe(true);
  });

  it("allows the note again once the window has passed", async () => {
    const start = new Date("2026-12-09T00:00:00Z").getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);

    const reverting = vi.fn().mockResolvedValue({ hash: TX_HASH, receipt: receipt("reverted") });
    const relayer = new TestRelayer({ broadcastWithdrawal: reverting }, database);
    for (let i = 0; i < MAX_RELAY_REVERTS; i++) {
      await relayer.handleRequest(await payload(80n), CHAIN_ID);
    }

    vi.setSystemTime(start + RELAY_REVERT_WINDOW_MS + 1);
    const later = new TestRelayer(
      { broadcastWithdrawal: vi.fn().mockResolvedValue({ hash: TX_HASH, receipt: receipt("success") }) },
      database,
    );
    expect((await later.handleRequest(await payload(80n), CHAIN_ID)).success).toBe(true);
  });

  it("does not count failures that never reached the chain", async () => {
    const failing = vi.fn().mockRejectedValue(BlockchainError.txError("simulation failed"));
    const relayer = new TestRelayer({ broadcastWithdrawal: failing }, database);
    for (let i = 0; i < MAX_RELAY_REVERTS + 1; i++) {
      await relayer.handleRequest(await payload(81n), CHAIN_ID);
    }
    expect(await database.countRelayReverts(CHAIN_ID, "81", 0)).toBe(0);
    expect(failing).toHaveBeenCalledTimes(MAX_RELAY_REVERTS + 1);
  });

  it("still reports the revert when recording it fails", async () => {
    vi.spyOn(database, "recordRelayRevert").mockRejectedValue(new Error("disk full"));
    const relayer = new TestRelayer(
      { broadcastWithdrawal: vi.fn().mockResolvedValue({ hash: TX_HASH, receipt: receipt("reverted") }) },
      database,
    );
    const result = await relayer.handleRequest(await payload(82n), CHAIN_ID);
    expect(result.success).toBe(false);
    expect(result.error).toContain(ErrorCode.TRANSACTION_REVERTED);
  });

  it("passes the gas-cap rejection through to the client", async () => {
    const relayer = new TestRelayer(
      { broadcastWithdrawal: vi.fn().mockRejectedValue(WithdrawalValidationError.relayGasTooHigh("too much")) },
      database,
    );
    const result = await relayer.handleRequest(await payload(83n), CHAIN_ID);
    expect(result.error).toContain(ErrorCode.RELAY_GAS_TOO_HIGH);
  });
});
