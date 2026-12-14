import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import {
  Address,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  Hex,
  Log,
  TransactionReceipt,
} from "viem";
import { RelayerConfig } from "../../src/config/index.js";
import { BlockchainError, ErrorCode } from "../../src/exceptions/base.exception.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { web3Provider } from "../../src/providers/web3.provider.js";
import { PrivacyPoolRelayer, relayFeeReceived } from "../../src/services/privacyPoolRelayer.service.js";
import { ChainId } from "../../src/types.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";
import { encodeWithdrawalData } from "../../src/utils.js";

// config.test.json: chain 31337, asset 0x1111… with fee_bps = 1000
const CHAIN_ID = 31337 as ChainId;
const ASSET = "0x1111111111111111111111111111111111111111" as Address;
const OTHER_TOKEN = "0x3333333333333333333333333333333333333333" as Address;
const POOL = "0x2222222222222222222222222222222222222222" as Address;
const RECIPIENT = "0x4444444444444444444444444444444444444444" as Address;
const FEE_RECIPIENT = "0x5555555555555555555555555555555555555555" as Address;
const STRANGER = "0x6666666666666666666666666666666666666666" as Address;
const TX_HASH = "0x00000000000000000000000000000000000000000000000000000000000000aa" as Hex;

const WITHDRAWN = 10_000n;
const RELAY_FEE_BPS = 1500n;
const FEE_GROSS = WITHDRAWN * RELAY_FEE_BPS / 10_000n; // 1500

let entrypoint: Address;

function transferLog(token: Address, from: Address, to: Address, value: bigint): Log {
  return {
    address: token,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }) as [Hex, ...Hex[]],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  };
}

function receipt(status: "success" | "reverted", logs: Log[] = []): TransactionReceipt {
  return {
    status,
    logs,
    transactionHash: TX_HASH,
    gasUsed: 100_000n,
    effectiveGasPrice: 1n,
  } as unknown as TransactionReceipt;
}

function payload(nullifier: bigint): WithdrawalPayload {
  const publicSignals = ["0", nullifier.toString(), WITHDRAWN.toString(), "0", "0", "0", "0", "0"];
  return {
    withdrawal: {
      processooor: entrypoint,
      data: encodeWithdrawalData({ recipient: RECIPIENT, feeRecipient: FEE_RECIPIENT, relayFeeBPS: RELAY_FEE_BPS }),
    },
    proof: { proof: {} as never, publicSignals: publicSignals as never },
    scope: 1n,
  } as WithdrawalPayload;
}

function sdkMock(broadcast: SdkProviderInterface["broadcastWithdrawal"]): SdkProviderInterface {
  return {
    verifyWithdrawal: vi.fn().mockResolvedValue(true),
    broadcastWithdrawal: vi.fn(broadcast),
    calculateContext: vi.fn(() => "0"),
    scopeData: vi.fn().mockResolvedValue({ poolAddress: POOL, assetAddress: ASSET }),
    getAssetConfig: vi.fn(),
  };
}

/** Real handleRequest / swap logic; validation, proof check and DB are stubbed. */
class TestRelayer extends PrivacyPoolRelayer {
  swap = vi.fn().mockResolvedValue("0xswap");
  dbMock = {
    createNewRequest: vi.fn(),
    updateBroadcastedRequest: vi.fn(),
    updateFailedRequest: vi.fn(),
    recordRelayRevert: vi.fn(),
    countRelayReverts: vi.fn().mockResolvedValue(0),
    pruneOlderThan: vi.fn().mockResolvedValue({ requests: 0, reverts: 0 }),
  };

  constructor(sdk: SdkProviderInterface) {
    super();
    this.sdkProvider = sdk;
    this.db = this.dbMock as never;
    this.uniswapProvider = { swapExactInputForWeth: this.swap } as never;
  }

  protected override async validateWithdrawal() {}
  protected override async verifyProof() {
    return true;
  }
}

beforeEach(async () => {
  entrypoint = await new RelayerConfig().chain(CHAIN_ID).entrypointAddress();
  vi.mocked(web3Provider.getGasPrice).mockResolvedValue(1n);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("handleRequest relay receipt", () => {
  it("fails the request when the relay reverts on-chain", async () => {
    const relayer = new TestRelayer(sdkMock(async () => ({ hash: TX_HASH, receipt: receipt("reverted") })));
    const result = await relayer.handleRequest(payload(1n), CHAIN_ID);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Transaction reverted");
    expect(relayer.dbMock.updateFailedRequest).toHaveBeenCalled();
    expect(relayer.dbMock.updateBroadcastedRequest).not.toHaveBeenCalled();
    expect(relayer.swap).not.toHaveBeenCalled();
  });

  it("succeeds when the relay receipt is successful", async () => {
    const relayer = new TestRelayer(sdkMock(async () => ({ hash: TX_HASH, receipt: receipt("success") })));
    const result = await relayer.handleRequest(payload(2n), CHAIN_ID);
    expect(result.success).toBe(true);
    expect(result.txHash).toEqual(TX_HASH);
    expect(relayer.dbMock.updateBroadcastedRequest).toHaveBeenCalled();
  });
});

describe("handleRequest in-flight lock", () => {
  it("rejects a second request for the same nullifier while the first is in flight", async () => {
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => { finishFirst = resolve; });
    const broadcast = vi.fn()
      .mockImplementationOnce(async () => {
        await firstDone;
        return { hash: TX_HASH, receipt: receipt("success") };
      })
      .mockResolvedValue({ hash: TX_HASH, receipt: receipt("success") });
    const relayer = new TestRelayer(sdkMock(broadcast));

    const first = relayer.handleRequest(payload(3n), CHAIN_ID);
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledTimes(1));

    const second = await relayer.handleRequest(payload(3n), CHAIN_ID);
    expect(second.success).toBe(false);
    expect(second.error).toContain("already being processed");
    expect(broadcast).toHaveBeenCalledTimes(1);

    finishFirst();
    expect((await first).success).toBe(true);
  });

  it("does not block a different nullifier", async () => {
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => { finishFirst = resolve; });
    const broadcast = vi.fn()
      .mockImplementationOnce(async () => {
        await firstDone;
        return { hash: TX_HASH, receipt: receipt("success") };
      })
      .mockResolvedValue({ hash: TX_HASH, receipt: receipt("success") });
    const relayer = new TestRelayer(sdkMock(broadcast));

    const first = relayer.handleRequest(payload(4n), CHAIN_ID);
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledTimes(1));
    expect((await relayer.handleRequest(payload(5n), CHAIN_ID)).success).toBe(true);
    finishFirst();
    await first;
  });

  it("releases the lock after success and after failure", async () => {
    const relayer = new TestRelayer(sdkMock(async () => ({ hash: TX_HASH, receipt: receipt("reverted") })));
    expect((await relayer.handleRequest(payload(6n), CHAIN_ID)).success).toBe(false);
    // A failed attempt must not lock the note out forever.
    const again = await relayer.handleRequest(payload(6n), CHAIN_ID);
    expect(again.error).not.toContain("already being processed");

    const ok = new TestRelayer(sdkMock(async () => ({ hash: TX_HASH, receipt: receipt("success") })));
    expect((await ok.handleRequest(payload(7n), CHAIN_ID)).success).toBe(true);
    expect((await ok.handleRequest(payload(7n), CHAIN_ID)).success).toBe(true);
  });
});

describe("swapForNativeAndFund guards", () => {
  const swapArgs = (r: TransactionReceipt) => {
    const p = payload(9n);
    return [p.scope, p.withdrawal, p.proof, CHAIN_ID, r] as const;
  };

  it("refuses to swap for a reverted relay", async () => {
    const relayer = new TestRelayer(sdkMock(vi.fn()));
    const error = await relayer.swapForNativeAndFund(...swapArgs(receipt("reverted"))).catch((e) => e);
    expect(error).toBeInstanceOf(BlockchainError);
    expect(error.code).toEqual(ErrorCode.TRANSACTION_REVERTED);
    expect(relayer.swap).not.toHaveBeenCalled();
  });

  it("refuses to swap when the receipt shows no fee transfer", async () => {
    const relayer = new TestRelayer(sdkMock(vi.fn()));
    const error = await relayer.swapForNativeAndFund(...swapArgs(receipt("success"))).catch((e) => e);
    expect(error.code).toEqual(ErrorCode.RELAY_FEE_NOT_RECEIVED);
    expect(relayer.swap).not.toHaveBeenCalled();
  });

  it("refuses to swap when the fee transfer is short", async () => {
    const relayer = new TestRelayer(sdkMock(vi.fn()));
    const logs = [transferLog(ASSET, entrypoint, FEE_RECIPIENT, FEE_GROSS - 1n)];
    const error = await relayer.swapForNativeAndFund(...swapArgs(receipt("success", logs))).catch((e) => e);
    expect(error.code).toEqual(ErrorCode.RELAY_FEE_NOT_RECEIVED);
    expect(relayer.swap).not.toHaveBeenCalled();
  });

  it("swaps when the relay succeeded and delivered the fee", async () => {
    const relayer = new TestRelayer(sdkMock(vi.fn()));
    const logs = [
      transferLog(ASSET, entrypoint, RECIPIENT, WITHDRAWN - FEE_GROSS),
      transferLog(ASSET, entrypoint, FEE_RECIPIENT, FEE_GROSS),
    ];
    await expect(relayer.swapForNativeAndFund(...swapArgs(receipt("success", logs)))).resolves.toEqual("0xswap");
    expect(relayer.swap).toHaveBeenCalledWith(expect.objectContaining({
      feeGross: FEE_GROSS,
      tokenIn: ASSET,
      nativeRecipient: RECIPIENT,
    }));
  });
});

describe("relayFeeReceived", () => {
  it("only counts the asset sent from the Entrypoint to the fee recipient", () => {
    const logs = [
      transferLog(ASSET, entrypoint, FEE_RECIPIENT, 100n),       // counted
      transferLog(ASSET, entrypoint, FEE_RECIPIENT, 50n),        // counted
      transferLog(OTHER_TOKEN, entrypoint, FEE_RECIPIENT, 1000n), // wrong token
      transferLog(ASSET, STRANGER, FEE_RECIPIENT, 1000n),        // wrong sender
      transferLog(ASSET, entrypoint, STRANGER, 1000n),           // wrong recipient
    ];
    expect(relayFeeReceived(receipt("success", logs), ASSET, entrypoint, FEE_RECIPIENT)).toEqual(150n);
  });

  it("returns 0 for a receipt with no logs", () => {
    expect(relayFeeReceived(receipt("success"), ASSET, entrypoint, FEE_RECIPIENT)).toEqual(0n);
  });
});
