import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/privacyPoolRelayer.service.js");
vi.mock("../../src/providers/web3.provider.js");

import { Address } from "viem";
import { ErrorCode, QuoterError, RelayerError, SdkError } from "../../src/exceptions/base.exception.js";
import { relayQuoteHandler } from "../../src/handlers/index.js";
import { SdkProvider, sdkProvider, web3Provider } from "../../src/providers/index.js";
import { quoteService } from "../../src/services/index.js";
import { ChainId } from "../../src/types.js";

const CHAIN_ID = 31337 as ChainId;
const ASSET = "0x1111111111111111111111111111111111111111" as Address; // fee_bps = 1000 in config.test.json
const POOL = "0x2222222222222222222222222222222222222222" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

function newResMock() {
  const obj = vi.fn();
  const attrs = {
    status: vi.fn(() => newResMock()),
    json: vi.fn(() => newResMock()),
    locals: {
      marshalResponse: vi.fn(() => newResMock()),
    },
  };
  return Object.assign(obj, attrs);
}

function mockQuote(feeBPS: bigint) {
  vi.spyOn(quoteService, "quoteFeeBPSNative").mockResolvedValue({
    feeBPS,
    gasPrice: 1n,
    relayTxCost: 1n,
    path: [],
  } as never);
}

function mockAssetConfig(maxRelayFeeBPS: bigint) {
  vi.spyOn(sdkProvider, "getAssetConfig").mockResolvedValue({
    pool: POOL,
    minimumDepositAmount: 0n,
    vettingFeeBPS: 100n,
    maxRelayFeeBPS,
  });
}

describe("relayQuoteHandler max relay fee", () => {
  let resMock = newResMock();
  let nextMock = vi.fn();
  const req = () => ({ body: { chainId: CHAIN_ID, amount: 1000n, asset: ASSET } }) as never;

  beforeEach(() => {
    resMock = newResMock();
    nextMock = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("quotes normally when the fee is under the pool cap", async () => {
    mockQuote(1100n);
    mockAssetConfig(1200n);
    await relayQuoteHandler(req(), resMock as never, nextMock);
    expect(nextMock).not.toHaveBeenCalled();
    expect(resMock.status).toHaveBeenCalledWith(200);
  });

  it("quotes normally when the fee equals the pool cap", async () => {
    mockQuote(1200n);
    mockAssetConfig(1200n);
    await relayQuoteHandler(req(), resMock as never, nextMock);
    expect(nextMock).not.toHaveBeenCalled();
  });

  it("rejects a fee above the pool cap with a suggested minimum amount", async () => {
    // base 1000, quoted 1500 -> variable 500; cap 1200 -> headroom 200
    // min = ceil(1000 * 500 / 200) = 2500
    mockQuote(1500n);
    mockAssetConfig(1200n);
    await relayQuoteHandler(req(), resMock as never, nextMock);
    const error = nextMock.mock.calls[0][0];
    expect(error).toBeInstanceOf(QuoterError);
    expect(error.code).toEqual(ErrorCode.FEE_TOO_HIGH);
    expect(error.details.suggestedMinAmount).toEqual("2500");
    expect(resMock.status).not.toHaveBeenCalled();
  });

  it.each([
    ["below", 900n],
    ["equal to", 1000n],
  ])("refuses with FEE_BPS_OUT_OF_BOUNDS when the cap is %s the base fee", async (_label, cap) => {
    // base fee_bps 1000 alone reaches the cap: no amount fits, so there is no minimum to suggest
    mockQuote(1500n);
    mockAssetConfig(cap);
    await relayQuoteHandler(req(), resMock as never, nextMock);
    const error = nextMock.mock.calls[0][0];
    expect(error).toBeInstanceOf(RelayerError);
    expect(error.code).toEqual(ErrorCode.FEE_BPS_OUT_OF_BOUNDS);
    expect(error.details).toMatchObject({ baseFeeBPS: "1000", maxRelayFeeBPS: cap.toString() });
    expect(resMock.status).not.toHaveBeenCalled();
  });

  it("always includes the suggested minimum on FEE_TOO_HIGH", async () => {
    // smallest headroom: cap 1001, base 1000 -> min = ceil(1000 * 500 / 1) = 500000
    mockQuote(1500n);
    mockAssetConfig(1001n);
    await relayQuoteHandler(req(), resMock as never, nextMock);
    const error = nextMock.mock.calls[0][0];
    expect(error.code).toEqual(ErrorCode.FEE_TOO_HIGH);
    expect(error.details.suggestedMinAmount).toEqual("500000");
  });

  it("maps an asset with no pool to ASSET_NOT_SUPPORTED", async () => {
    mockQuote(1100n);
    vi.spyOn(sdkProvider, "getAssetConfig").mockRejectedValue(SdkError.assetNotRegistered("not registered"));
    await relayQuoteHandler(req(), resMock as never, nextMock);
    const error = nextMock.mock.calls[0][0];
    expect(error).toBeInstanceOf(QuoterError);
    expect(error.code).toEqual(ErrorCode.ASSET_NOT_SUPPORTED);
  });

  it("fails closed with a quoter error when the pool config cannot be read", async () => {
    mockQuote(1100n);
    vi.spyOn(sdkProvider, "getAssetConfig").mockRejectedValue(new Error("rpc down"));
    await relayQuoteHandler(req(), resMock as never, nextMock);
    const error = nextMock.mock.calls[0][0];
    expect(error).toBeInstanceOf(QuoterError);
    expect(error.code).toEqual(ErrorCode.QUOTE_ERROR);
    expect(resMock.status).not.toHaveBeenCalled();
  });
});

describe("SdkProvider.getAssetConfig", () => {
  let readContract: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    readContract = vi.fn();
    vi.mocked(web3Provider.client).mockResolvedValue({ readContract } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the on-chain config and serves repeats from cache", async () => {
    readContract.mockResolvedValue([POOL, 5n, 100n, 1200n]);
    const provider = new SdkProvider();
    const first = await provider.getAssetConfig(CHAIN_ID, ASSET);
    const second = await provider.getAssetConfig(CHAIN_ID, ASSET);
    expect(first).toEqual({ pool: POOL, minimumDepositAmount: 5n, vettingFeeBPS: 100n, maxRelayFeeBPS: 1200n });
    expect(second).toEqual(first);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("throws ASSET_NOT_SUPPORTED for an unregistered asset", async () => {
    readContract.mockResolvedValue([ZERO, 0n, 0n, 0n]);
    const provider = new SdkProvider();
    await expect(provider.getAssetConfig(CHAIN_ID, ASSET)).rejects.toMatchObject({
      code: ErrorCode.ASSET_NOT_SUPPORTED,
    });
  });

  it("caches the not-registered answer so repeat probes don't hit the RPC", async () => {
    readContract.mockResolvedValue([ZERO, 0n, 0n, 0n]);
    const provider = new SdkProvider();
    for (let i = 0; i < 3; i++) {
      await expect(provider.getAssetConfig(CHAIN_ID, ASSET)).rejects.toMatchObject({
        code: ErrorCode.ASSET_NOT_SUPPORTED,
      });
    }
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("wraps RPC failures in an SDK error and does not cache them", async () => {
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    const provider = new SdkProvider();
    await expect(provider.getAssetConfig(CHAIN_ID, ASSET)).rejects.toMatchObject({
      code: ErrorCode.SDK_ERROR,
    });
    readContract.mockResolvedValue([POOL, 0n, 0n, 1200n]);
    await expect(provider.getAssetConfig(CHAIN_ID, ASSET)).resolves.toMatchObject({ maxRelayFeeBPS: 1200n });
    expect(readContract).toHaveBeenCalledTimes(2);
  });
});
