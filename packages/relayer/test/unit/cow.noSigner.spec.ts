import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

const adapterCtor = vi.fn();
const setSigner = vi.fn();
vi.mock("@cowprotocol/sdk-viem-adapter", () => ({
  ViemAdapter: class {
    constructor(opts: unknown) {
      adapterCtor(opts);
    }
    setSigner = setSigner;
  },
}));

const getQuoteOnly = vi.fn();
const getQuote = vi.fn();
vi.mock("@cowprotocol/cow-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cowprotocol/cow-sdk")>()),
  TradingSdk: class {
    getQuoteOnly = getQuoteOnly;
    getQuote = getQuote;
  },
}));

import { RelayerConfig } from "../../src/config/index.js";
import { QuoterError } from "../../src/exceptions/base.exception.js";
import { CowProvider } from "../../src/providers/cow/cow.provider.js";
import { web3Provider } from "../../src/providers/web3.provider.js";
import { ChainId } from "../../src/types.js";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const FEE_RECEIVER = "0x1212121212121212121212121212121212121212";

afterEach(() => {
  vi.restoreAllMocks();
  adapterCtor.mockClear();
  setSigner.mockClear();
  getQuoteOnly.mockReset();
  getQuote.mockReset();
});

describe("CowProvider without the relayer key", () => {
  it("quotes without reading or passing the signer key", async () => {
    // The test config only has chain 31337, which CoW doesn't support.
    const chainConfigProto = Object.getPrototypeOf(new RelayerConfig().chain(31337 as ChainId));
    const keyRead = vi.spyOn(chainConfigProto, "signerPrivateKey");
    vi.spyOn(chainConfigProto, "feeReceiverAddress").mockResolvedValue(FEE_RECEIVER);
    vi.mocked(web3Provider.client).mockResolvedValue({
      readContract: vi.fn().mockResolvedValue(6),
    } as never);
    getQuoteOnly.mockResolvedValue({
      quoteResponse: { quote: { sellAmount: "1000000", buyAmount: "400000000000000" } },
    });

    const provider = new CowProvider();
    const quote = await provider.quoteNativeToken({ chainId: 1 as ChainId, tokenAddress: USDC as never, amount: 1_000_000n });

    expect(quote.valueOut.amount).toBe(400000000000000n);
    expect(getQuote).not.toHaveBeenCalled();
    expect(setSigner).not.toHaveBeenCalled();
    expect(keyRead).not.toHaveBeenCalled();
    for (const [opts] of adapterCtor.mock.calls) {
      expect(Object.keys(opts as object)).toEqual(["provider"]);
    }

    const [params] = getQuoteOnly.mock.calls[0]!;
    expect(params.owner).toBe(FEE_RECEIVER);
    expect(params.amount).toBe("1000000");
  });

  it("refuses to swap", async () => {
    const provider = new CowProvider();
    await expect(provider.swapExactInputForWeth({} as never)).rejects.toBeInstanceOf(QuoterError);
  });
});
