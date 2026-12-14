import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");
vi.mock("../../src/providers/uniswap/createPermit.js", () => ({
  createPermit2: vi.fn(async ({ assetAddress, allowanceAmount, routerAddress }) => [
    {
      spender: routerAddress,
      details: { token: assetAddress, amount: allowanceAmount, expiration: 4_000_000_000, nonce: 0 },
      sigDeadline: 4_000_000_000n,
    },
    `0x${"11".repeat(65)}`,
  ]),
}));
vi.mock("../../src/providers/uniswap/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/providers/uniswap/constants.js")>()),
  getRouterAddress: () => "0x00000000000000000000000000000000000000aa",
  getPermit2Address: () => "0x00000000000000000000000000000000000000bb",
}));

import { Address, Hex } from "viem";
import { RelayerError } from "../../src/exceptions/base.exception.js";
import { web3Provider } from "../../src/providers/web3.provider.js";
import { encodePath } from "../../src/providers/uniswap/pools.js";
import {
  SWAP_DEADLINE_SECONDS,
  SWAP_SLIPPAGE_BPS,
  swapMinAmountOut,
  UniswapProvider,
} from "../../src/providers/uniswap/uniswap.provider.js";
import { ChainId } from "../../src/types.js";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const RECIPIENT = "0x4444444444444444444444444444444444444444" as Address;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("swapMinAmountOut", () => {
  it("bounds the output at the quote minus slippage", () => {
    expect(SWAP_SLIPPAGE_BPS).toBe(100n);
    expect(swapMinAmountOut(1_000_000n, 100_000n)).toBe(990_000n);
  });

  it("never goes below the relayer's gas refund", () => {
    expect(swapMinAmountOut(100_500n, 100_000n)).toBe(100_000n);
  });

  it("refuses a swap that cannot cover the refund", () => {
    expect(() => swapMinAmountOut(100_000n, 100_000n)).toThrow(RelayerError);
    expect(() => swapMinAmountOut(50_000n, 100_000n)).toThrow(RelayerError);
  });
});

describe("UniswapProvider.planSwapForWeth", () => {
  it("uses the direct pool with the greatest output for the swapped amount", async () => {
    const provider = new UniswapProvider();
    const best = vi.spyOn(provider, "findGreatestOutputForPair").mockResolvedValue({
      fee: 3000,
      result: [777n, 0n, 0, 0n],
    } as never);

    const plan = await provider.planSwapForWeth(1 as ChainId, USDC, 5_000n);

    expect(best).toHaveBeenCalledWith(expect.objectContaining({ addressIn: USDC, addressOut: WETH, amountIn: 5_000n }));
    expect(plan).toEqual({ path: [USDC, 3000, WETH], expectedOut: 777n });
  });

  it("falls back to a quoted multi-hop route when no direct pool quotes", async () => {
    const provider = new UniswapProvider();
    vi.spyOn(provider, "findGreatestOutputForPair").mockResolvedValue(undefined as never);
    const route = [USDC, 500, "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address, 500, WETH];
    vi.spyOn(provider, "findSingleOrMultiHopPath").mockResolvedValue(route as never);
    const quoteExactInput = vi.fn().mockResolvedValue({ result: [555n, [], [], 0n] });
    vi.spyOn(provider, "getQuoter").mockResolvedValue({ simulate: { quoteExactInput } } as never);

    const plan = await provider.planSwapForWeth(1 as ChainId, USDC, 5_000n);

    expect(plan).toEqual({ path: route, expectedOut: 555n });
    expect(quoteExactInput).toHaveBeenCalledWith([encodePath(route as never), 5_000n]);
  });
});

describe("UniswapProvider.swapExactInputForWeth", () => {
  const params = {
    chainId: 1 as ChainId,
    tokenIn: USDC,
    feeGross: 10_000n,
    feeBase: 1_000n,
    refundAmount: 100_000n,
    nativeRecipient: RECIPIENT,
    feeReceiver: RECIPIENT,
  };

  it("swaps the planned route with a slippage-bounded minimum", async () => {
    const provider = new UniswapProvider();
    const plan = vi.spyOn(provider, "planSwapForWeth").mockResolvedValue({ path: [USDC, 500, WETH], expectedOut: 1_000_000n });
    const simulate = vi.spyOn(provider, "simulateSwapExactInputForWeth").mockResolvedValue({} as never);
    const writeContract = vi.fn().mockResolvedValue("0xswap");
    vi.mocked(web3Provider.signer).mockResolvedValue({ writeContract } as never);

    await expect(provider.swapExactInputForWeth(params)).resolves.toBe("0xswap");

    expect(plan).toHaveBeenCalledWith(1, USDC, 9_000n);
    expect(simulate).toHaveBeenCalledWith(expect.objectContaining({
      encodedPath: encodePath([USDC, 500, WETH] as never),
      minAmountOut: 990_000n,
    }));
  });

  it("does not send a swap that cannot cover the refund", async () => {
    const provider = new UniswapProvider();
    vi.spyOn(provider, "planSwapForWeth").mockResolvedValue({ path: [USDC, 500, WETH], expectedOut: 90_000n });
    const simulate = vi.spyOn(provider, "simulateSwapExactInputForWeth");

    await expect(provider.swapExactInputForWeth(params)).rejects.toThrow(RelayerError);
    expect(simulate).not.toHaveBeenCalled();
  });
});

describe("UniswapProvider.simulateSwapExactInputForWeth", () => {
  it("passes the minimum to the swap and unwrap steps and sets a deadline", async () => {
    const provider = new UniswapProvider();
    vi.spyOn(provider, "approvePermit2forERC20").mockResolvedValue();
    const execute = vi.fn(async (args: unknown[]) => ({
      request: { address: "0x00000000000000000000000000000000000000aa", abi: [], functionName: "execute", args },
    }));
    vi.spyOn(provider, "getRouter").mockReturnValue({
      address: "0x00000000000000000000000000000000000000aa",
      simulate: { execute },
    } as never);
    vi.mocked(web3Provider.client).mockResolvedValue({ estimateContractGas: vi.fn().mockResolvedValue(100_000n) } as never);
    const relayerInstructions = vi.spyOn(UniswapProvider, "createInstructionsIfFeeReceiverIsRelayer");
    const otherInstructions = vi.spyOn(UniswapProvider, "createInstructionsIfFeeReceiverIsNotRelayer");

    const before = Math.floor(Date.now() / 1000);
    await provider.simulateSwapExactInputForWeth({
      chainId: 31337 as ChainId,
      tokenIn: USDC,
      feeGross: 10_000n,
      feeBase: 1_000n,
      refundAmount: 100_000n,
      nativeRecipient: RECIPIENT,
      feeReceiver: RECIPIENT,
      encodedPath: encodePath([USDC, 500, WETH] as never) as Hex,
      minAmountOut: 990_000n,
    });

    const builder = relayerInstructions.mock.calls[0] ?? otherInstructions.mock.calls[0];
    expect(builder![0].minAmountOut).toBe(990_000n);
    expect(builder![0].refundAmount).toBe(100_000n);

    const [executeArgs] = execute.mock.calls[0]!;
    expect(executeArgs).toHaveLength(3);
    const deadline = Number(executeArgs[2] as bigint);
    expect(deadline).toBeGreaterThanOrEqual(before + SWAP_DEADLINE_SECONDS);
    expect(deadline).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS);
  });

  it("falls back to the refund as minimum when none is given", async () => {
    const provider = new UniswapProvider();
    vi.spyOn(provider, "approvePermit2forERC20").mockResolvedValue();
    vi.spyOn(provider, "getRouter").mockReturnValue({
      address: "0x00000000000000000000000000000000000000aa",
      simulate: { execute: vi.fn(async (args: unknown[]) => ({ request: { args } })) },
    } as never);
    vi.mocked(web3Provider.client).mockResolvedValue({ estimateContractGas: vi.fn().mockResolvedValue(1n) } as never);
    const relayerInstructions = vi.spyOn(UniswapProvider, "createInstructionsIfFeeReceiverIsRelayer");
    const otherInstructions = vi.spyOn(UniswapProvider, "createInstructionsIfFeeReceiverIsNotRelayer");

    await provider.simulateSwapExactInputForWeth({
      chainId: 31337 as ChainId,
      tokenIn: USDC,
      feeGross: 10_000n,
      feeBase: 1_000n,
      refundAmount: 100_000n,
      nativeRecipient: RECIPIENT,
      feeReceiver: RECIPIENT,
      encodedPath: encodePath([USDC, 500, WETH] as never) as Hex,
    });

    const builder = relayerInstructions.mock.calls[0] ?? otherInstructions.mock.calls[0];
    expect(builder![0].minAmountOut).toBe(100_000n);
  });
});
