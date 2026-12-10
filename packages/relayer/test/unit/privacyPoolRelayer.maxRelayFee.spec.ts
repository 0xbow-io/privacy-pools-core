import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { Address } from "viem";
import { ErrorCode, SdkError, WithdrawalValidationError } from "../../src/exceptions/base.exception.js";
import { RelayerConfig } from "../../src/config/index.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { PrivacyPoolRelayer } from "../../src/services/privacyPoolRelayer.service.js";
import { quoteService } from "../../src/services/quote.service.js";
import { ChainId } from "../../src/types.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";
import { encodeWithdrawalData } from "../../src/utils.js";

// config.test.json: fee_bps = 1000, min_withdraw_amount = 200
const CHAIN_ID = 31337 as ChainId;
const ASSET = "0x1111111111111111111111111111111111111111" as Address;
const POOL = "0x2222222222222222222222222222222222222222" as Address;
const FEE_RECIPIENT = "0x1212121212121212121212121212121212121212" as Address;
const CONTEXT = 0xc0ffeen;
const WITHDRAWN_VALUE = 1000n;

/** Exposes the real validateWithdrawal with an injectable SDK provider. */
class TestRelayer extends PrivacyPoolRelayer {
  constructor(sdk: SdkProviderInterface) {
    super();
    this.sdkProvider = sdk;
  }
  validate(wp: WithdrawalPayload, chainId: ChainId) {
    return this.validateWithdrawal(wp, chainId);
  }
}

function sdkMock(getAssetConfig: SdkProviderInterface["getAssetConfig"]): SdkProviderInterface {
  return {
    verifyWithdrawal: vi.fn().mockResolvedValue(true),
    broadcastWithdrawal: vi.fn().mockResolvedValue({ hash: "0xTx" }),
    calculateContext: vi.fn(() => CONTEXT.toString()),
    scopeData: vi.fn().mockResolvedValue({ poolAddress: POOL, assetAddress: ASSET }),
    getAssetConfig: vi.fn(getAssetConfig),
  };
}

function configWithMax(maxRelayFeeBPS: bigint) {
  return async () => ({ pool: POOL, minimumDepositAmount: 0n, vettingFeeBPS: 100n, maxRelayFeeBPS });
}

async function payload(relayFeeBPS: bigint): Promise<WithdrawalPayload> {
  const entrypoint = await new RelayerConfig().chain(CHAIN_ID).entrypointAddress();
  const publicSignals = ["0", "0", WITHDRAWN_VALUE.toString(), "0", "0", "0", "0", CONTEXT.toString()];
  return {
    withdrawal: {
      processooor: entrypoint,
      data: encodeWithdrawalData({ recipient: ASSET, feeRecipient: FEE_RECIPIENT, relayFeeBPS }),
    },
    proof: { proof: {} as never, publicSignals: publicSignals as never },
    scope: 1n,
  } as WithdrawalPayload;
}

describe("PrivacyPoolRelayer.validateWithdrawal max relay fee", () => {
  beforeEach(() => {
    // No fee commitment -> the relayer re-quotes; keep the live quote under any relay fee used here.
    vi.spyOn(quoteService, "quoteFeeBPSNative").mockResolvedValue({ feeBPS: 1000n } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("accepts a relay fee under the pool cap", async () => {
    const relayer = new TestRelayer(sdkMock(configWithMax(1200n)));
    await expect(relayer.validate(await payload(1100n), CHAIN_ID)).resolves.toBeUndefined();
  });

  it("accepts a relay fee equal to the pool cap", async () => {
    const relayer = new TestRelayer(sdkMock(configWithMax(1200n)));
    await expect(relayer.validate(await payload(1200n), CHAIN_ID)).resolves.toBeUndefined();
  });

  it("rejects a relay fee above the pool cap with FEE_TOO_HIGH", async () => {
    const relayer = new TestRelayer(sdkMock(configWithMax(1200n)));
    const error = await relayer.validate(await payload(1201n), CHAIN_ID).catch((e) => e);
    expect(error).toBeInstanceOf(WithdrawalValidationError);
    expect(error.code).toEqual(ErrorCode.FEE_TOO_HIGH);
  });

  it("checks the cap for the asset resolved from the scope", async () => {
    const sdk = sdkMock(configWithMax(1200n));
    const relayer = new TestRelayer(sdk);
    await relayer.validate(await payload(1100n), CHAIN_ID);
    expect(sdk.getAssetConfig).toHaveBeenCalledWith(CHAIN_ID, ASSET);
  });

  it("maps an asset with no pool to ASSET_NOT_SUPPORTED", async () => {
    const relayer = new TestRelayer(sdkMock(async () => {
      throw SdkError.assetNotRegistered("not registered");
    }));
    const error = await relayer.validate(await payload(1100n), CHAIN_ID).catch((e) => e);
    expect(error).toBeInstanceOf(WithdrawalValidationError);
    expect(error.code).toEqual(ErrorCode.ASSET_NOT_SUPPORTED);
  });

  it("rethrows other pool config failures unchanged", async () => {
    const rpcError = SdkError.assetConfigError(new Error("rpc down"));
    const relayer = new TestRelayer(sdkMock(async () => {
      throw rpcError;
    }));
    await expect(relayer.validate(await payload(1100n), CHAIN_ID)).rejects.toBe(rpcError);
  });
});
