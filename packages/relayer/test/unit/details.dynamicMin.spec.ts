import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/privacyPoolRelayer.service.js");
vi.mock("../../src/providers/web3.provider.js");

import { Address } from "viem";
import { ErrorCode, SdkError } from "../../src/exceptions/base.exception.js";
import { relayerDetailsHandler } from "../../src/handlers/index.js";
import { sdkProvider } from "../../src/providers/index.js";
import { quoteService } from "../../src/services/index.js";
import { ChainId } from "../../src/types.js";

// config.test.json: fee_bps = 1000, min_withdraw_amount = 200
const CHAIN_ID = 31337 as ChainId;
const ASSET = "0x1111111111111111111111111111111111111111" as Address;
const POOL = "0x2222222222222222222222222222222222222222" as Address;
const CONFIGURED_MIN = 200n;

// The dynamic-min cache is module-level and keyed by chain+asset. Each test jumps
// the clock far ahead so it starts with an expired cache.
let clock = Date.UTC(2030, 0, 1);
function freshClock() {
  clock += 24 * 60 * 60 * 1000;
  vi.setSystemTime(clock);
}
function advance(ms: number) {
  clock += ms;
  vi.setSystemTime(clock);
}

function newResMock() {
  const marshalResponse = vi.fn((x) => x);
  const json = vi.fn();
  const res = {
    status: vi.fn(() => ({ json })),
    locals: { marshalResponse },
  };
  return { res, marshalResponse };
}

async function callDetails(): Promise<{ minWithdrawAmount?: string; next: ReturnType<typeof vi.fn>; }> {
  const { res, marshalResponse } = newResMock();
  const next = vi.fn();
  const req = { parsedQuery: { chainId: CHAIN_ID, assetAddress: ASSET } };
  await relayerDetailsHandler(req as never, res as never, next);
  const marshalled = marshalResponse.mock.calls[0]?.[0];
  return { minWithdrawAmount: marshalled?.toJSON().minWithdrawAmount, next };
}

function mockAssetConfig(maxRelayFeeBPS: bigint) {
  return vi.spyOn(sdkProvider, "getAssetConfig").mockResolvedValue({
    pool: POOL,
    minimumDepositAmount: 0n,
    vettingFeeBPS: 100n,
    maxRelayFeeBPS,
  });
}

function mockProbeFee(feeBPS: bigint) {
  return vi.spyOn(quoteService, "quoteFeeBPSNative").mockResolvedValue({
    feeBPS,
    gasPrice: 1n,
    relayTxCost: 1n,
    path: [],
  } as never);
}

describe("relayerDetailsHandler dynamic minWithdrawAmount", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    freshClock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("raises the minimum when the pool cap needs a bigger withdrawal", async () => {
    // probe 200 at 1500 BPS -> variable 500; cap 1200 -> headroom 200
    // min = 2 * ceil(200 * 500 / 200) = 1000
    mockAssetConfig(1200n);
    const quote = mockProbeFee(1500n);
    const { minWithdrawAmount, next } = await callDetails();
    expect(minWithdrawAmount).toEqual("1000");
    expect(quote).toHaveBeenCalledWith(expect.objectContaining({ amountIn: CONFIGURED_MIN, baseFeeBPS: 1000n, extraGas: false }));
    expect(next).toHaveBeenCalledWith();
  });

  it("keeps the configured minimum when it is already above the dynamic one", async () => {
    // variable 10 -> min = 2 * ceil(200 * 10 / 200) = 20 < 200
    mockAssetConfig(1200n);
    mockProbeFee(1010n);
    const { minWithdrawAmount } = await callDetails();
    expect(minWithdrawAmount).toEqual(CONFIGURED_MIN.toString());
  });

  it.each([
    ["below", 900n],
    ["equal to", 1000n],
  ])("refuses with FEE_BPS_OUT_OF_BOUNDS and skips the probe when the cap is %s the base fee", async (_label, cap) => {
    mockAssetConfig(cap); // base fee_bps 1000
    const quote = mockProbeFee(1500n);
    const { minWithdrawAmount, next } = await callDetails();
    expect(minWithdrawAmount).toBeUndefined();
    expect(next.mock.calls[0]?.[0]).toMatchObject({
      code: ErrorCode.FEE_BPS_OUT_OF_BOUNDS,
      details: { baseFeeBPS: "1000", maxRelayFeeBPS: cap.toString() },
    });
    expect(quote).not.toHaveBeenCalled();
  });

  it("serves a computed minimum from cache for 60s", async () => {
    mockAssetConfig(1200n);
    const quote = mockProbeFee(1500n);
    await callDetails();
    advance(59_000);
    const { minWithdrawAmount } = await callDetails();
    expect(minWithdrawAmount).toEqual("1000");
    expect(quote).toHaveBeenCalledTimes(1);

    advance(2_000);
    await callDetails();
    expect(quote).toHaveBeenCalledTimes(2);
  });

  it("refuses an asset that is configured but has no pool on-chain", async () => {
    vi.spyOn(sdkProvider, "getAssetConfig").mockRejectedValue(SdkError.assetNotRegistered("no pool"));
    const probe = mockProbeFee(1500n);
    const { minWithdrawAmount, next } = await callDetails();
    expect(minWithdrawAmount).toBeUndefined();
    expect(next.mock.calls[0]?.[0]).toMatchObject({ code: ErrorCode.ASSET_NOT_SUPPORTED });
    expect(probe).not.toHaveBeenCalled();
  });

  it("falls back to the configured minimum when the pool config read fails", async () => {
    vi.spyOn(sdkProvider, "getAssetConfig").mockRejectedValue(new Error("rpc down"));
    const { minWithdrawAmount, next } = await callDetails();
    expect(minWithdrawAmount).toEqual(CONFIGURED_MIN.toString());
    expect(next).toHaveBeenCalledWith();
  });

  it("falls back when the probe quote fails", async () => {
    mockAssetConfig(1200n);
    vi.spyOn(quoteService, "quoteFeeBPSNative").mockRejectedValue(new Error("quoter down"));
    const { minWithdrawAmount } = await callDetails();
    expect(minWithdrawAmount).toEqual(CONFIGURED_MIN.toString());
  });

  it("remembers a failure for 15s before retrying", async () => {
    const getAssetConfig = vi.spyOn(sdkProvider, "getAssetConfig").mockRejectedValue(new Error("rpc down"));
    await callDetails();
    advance(14_000);
    await callDetails();
    expect(getAssetConfig).toHaveBeenCalledTimes(1);

    advance(2_000);
    await callDetails();
    expect(getAssetConfig).toHaveBeenCalledTimes(2);
  });
});
