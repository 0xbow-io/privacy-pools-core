import { Address } from "viem";
import { quoteProvider, web3Provider } from "../providers/index.js";
import { QuoterError } from "../exceptions/base.exception.js";
import { ChainId } from "../types.js";

interface QuoteFeeBPSParams {
  chainId: ChainId,
  assetAddress: Address,
  amountIn: bigint,
  baseFeeBPS: bigint,
  extraGas: boolean;
};

const NativeAddress = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
// WETH predeploy on OP Stack chains (Optimism, Base). Priced 1:1 with ETH.
const OpStackWethAddress = "0x4200000000000000000000000000000000000006";

export interface QuoteFee {
  feeBPS: bigint;
  path: (string | number)[];
  gasPrice: bigint;
  relayTxCost: bigint;
  extraGasTxCost?: bigint;
  extraGasFundAmount?: bigint;
  out?: bigint;
};

export class QuoteService {

  readonly relayTxCost: bigint;
  readonly extraGasTxCost: bigint;
  readonly extraGasFundAmount: bigint;

  constructor() {
    // a typical withdrawal costs between 450k-650k gas
    this.relayTxCost = 650_000n;
    // approximate value of a uniswap Router call. Can vary greatly if doing multi-hop swaps.
    this.extraGasTxCost = 320_000n;
    // this gas will be transformed into equivalent native units at the time of the fund swap.
    this.extraGasFundAmount = 600_000n;
  }

  async netFeeBPSNative(baseFee: bigint, balance: bigint, nativeQuote: { num: bigint, den: bigint; }, gasPrice: bigint, extraGasUnits: bigint): Promise<bigint> {
    // A zero amount, or a token amount worth 0 native units (e.g. 1 unit of USDC is
    // entirely eaten by the Uniswap pool fee), cannot cover any gas cost.
    if (balance <= 0n || nativeQuote.num <= 0n || nativeQuote.den <= 0n) {
      throw QuoterError.amountTooLow(
        `Amount ${balance} is too small to quote: it is worth ${nativeQuote.num} native units`,
      );
    }
    const totalGasUnits = this.relayTxCost + extraGasUnits;
    const nativeCosts = (1n * gasPrice * totalGasUnits);
    return baseFee + nativeQuote.den * 10_000n * nativeCosts / balance / nativeQuote.num;
  }

  async quoteFeeBPSNative(quoteParams: QuoteFeeBPSParams): Promise<QuoteFee> {
    const { chainId, assetAddress, amountIn, baseFeeBPS, extraGas } = quoteParams;

    const gasPrice = await web3Provider.getGasPrice(chainId);

    const EXTRA_GAS_AMOUNT = this.extraGasTxCost + this.extraGasFundAmount;
    const extraGasUnits = extraGas ? EXTRA_GAS_AMOUNT : 0n;
    const extraGasDetail = extraGas ? { extraGasTxCost: this.extraGasTxCost, extraGasFundAmount: this.extraGasFundAmount } : undefined;

    let quote: { num: bigint, den: bigint; path: (string | number)[]; };
    if (assetAddress.toLowerCase() === NativeAddress.toLowerCase()) {
      quote = { num: 1n, den: 1n, path: [] };
    } else if (assetAddress.toLowerCase() === OpStackWethAddress.toLowerCase()) {
      quote = { num: 1n, den: 1n, path: [] };
    } else {
      quote = await quoteProvider.quoteNativeTokenInERC20(chainId, assetAddress, amountIn);
    }

    const feeBPS = await this.netFeeBPSNative(baseFeeBPS, amountIn, quote, gasPrice, extraGasUnits);

    return {
      feeBPS,
      gasPrice,
      relayTxCost: this.relayTxCost,
      ...extraGasDetail,
      path: quote.path,
      out: quote.num
    };
  }

}

export const quoteService = new QuoteService();
