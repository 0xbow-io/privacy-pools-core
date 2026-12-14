import { afterEach, describe, expect, it, vi } from "vitest";
import { Address } from "viem";
import { uniswapProvider } from "../../src/providers/uniswap/uniswap.provider.js";
import { ChainId } from "../../src/types.js";

const TOKEN = "0x3333333333333333333333333333333333333333" as Address;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";

describe("UniswapProvider.quoteNativeToken multi-hop fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("tries the next intermediate token when a multi-hop quote fails", async () => {
    vi.spyOn(uniswapProvider, "quote").mockRejectedValue(new Error("no direct pool"));
    const quoted = {
      valueIn: { amount: 1000n, decimals: 6 },
      valueOut: { amount: 5n, decimals: 18 },
      path: [TOKEN, "500", USDT, "500", "WETH"],
    };
    const multiHop = vi
      .spyOn(uniswapProvider, "quoteMultiHop")
      .mockRejectedValueOnce(new Error("no USDC route"))
      .mockResolvedValueOnce(quoted);

    const result = await uniswapProvider.quoteNativeToken({ chainId: 1 as ChainId, tokenAddress: TOKEN, amount: 1000n });

    expect(result).toEqual(quoted);
    expect(multiHop).toHaveBeenCalledTimes(2);
    expect(multiHop.mock.calls[1]![0].path[1]).toBe(USDT);
  });

  it("rethrows the direct-quote error when every route fails", async () => {
    const direct = new Error("no direct pool");
    vi.spyOn(uniswapProvider, "quote").mockRejectedValue(direct);
    vi.spyOn(uniswapProvider, "quoteMultiHop").mockRejectedValue(new Error("no route"));

    await expect(
      uniswapProvider.quoteNativeToken({ chainId: 1 as ChainId, tokenAddress: TOKEN, amount: 1000n }),
    ).rejects.toBe(direct);
  });
});
