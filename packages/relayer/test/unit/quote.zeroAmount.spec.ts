import { afterEach, describe, expect, it, vi } from "vitest";
import { Address } from "viem";
import { ErrorCode, QuoterError } from "../../src/exceptions/base.exception.js";
import { errorHandlerMiddleware } from "../../src/middlewares/base.js";
import { quoteProvider, web3Provider } from "../../src/providers/index.js";
import { validateQuoteBody } from "../../src/schemes/relayer/quote.scheme.js";
import { quoteService } from "../../src/services/quote.service.js";
import { ChainId } from "../../src/types.js";

const CHAIN_ID = 1 as ChainId;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;

describe("quote request schema", () => {
  const body = (amount: unknown) => ({ chainId: 1, amount, asset: USDC });

  it("rejects a zero amount", () => {
    expect(validateQuoteBody(body("0")).success).toBe(false);
    expect(validateQuoteBody(body(0)).success).toBe(false);
  });

  it("rejects a negative amount", () => {
    expect(validateQuoteBody(body("-1")).success).toBe(false);
  });

  it("accepts a positive amount", () => {
    const result = validateQuoteBody(body("1"));
    expect(result.success).toBe(true);
    expect(result.data?.amount).toBe(1n);
  });
});

describe("QuoteService fee calculation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const expectAmountLow = async (promise: Promise<unknown>) => {
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(QuoterError);
    expect((error as QuoterError).code).toBe(ErrorCode.AMOUNT_LOW);
  };

  it("rejects a zero balance instead of dividing by zero", async () => {
    await expectAmountLow(quoteService.netFeeBPSNative(10n, 0n, { num: 1n, den: 1n }, 1n, 0n));
  });

  it("rejects a token amount worth 0 native units instead of dividing by zero", async () => {
    await expectAmountLow(quoteService.netFeeBPSNative(10n, 1n, { num: 0n, den: 1n }, 1n, 0n));
  });

  it("still computes the fee for a normal quote", async () => {
    // 650k gas * 1 wei on 1e18 native units: 10_000 * 650_000 / 1e18 rounds to 0 extra BPS
    await expect(
      quoteService.netFeeBPSNative(10n, 10n ** 18n, { num: 1n, den: 1n }, 1n, 0n),
    ).resolves.toBe(10n);
    // 650k gas * 1e9 wei on 1e15: 10_000 * 6.5e14 / 1e15 = 6500 extra BPS
    await expect(
      quoteService.netFeeBPSNative(10n, 10n ** 15n, { num: 1n, den: 1n }, 10n ** 9n, 0n),
    ).resolves.toBe(6510n);
  });

  it("returns AMOUNT_LOW when the swap quoter values the amount at 0 (1 unit of USDC)", async () => {
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(10n ** 9n);
    vi.spyOn(quoteProvider, "quoteNativeTokenInERC20").mockResolvedValue({
      num: 0n,
      den: 1n,
      path: [USDC, "500", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"],
    });

    await expectAmountLow(
      quoteService.quoteFeeBPSNative({
        chainId: CHAIN_ID,
        assetAddress: USDC,
        amountIn: 1n,
        baseFeeBPS: 10n,
        extraGas: false,
      }),
    );
  });

  it("returns AMOUNT_LOW for a zero native amount", async () => {
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(10n ** 9n);

    await expectAmountLow(
      quoteService.quoteFeeBPSNative({
        chainId: CHAIN_ID,
        assetAddress: NATIVE,
        amountIn: 0n,
        baseFeeBPS: 10n,
        extraGas: false,
      }),
    );
  });
});

describe("error response", () => {
  it("maps AMOUNT_LOW to a 400, not a 500", () => {
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })) };
    errorHandlerMiddleware(QuoterError.amountTooLow("too small"), {} as never, res as never, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: ErrorCode.AMOUNT_LOW }));
  });
});
