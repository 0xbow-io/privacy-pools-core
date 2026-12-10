import { Address } from "@0xbow/privacy-pools-core-sdk";
import { TradingSdk, SupportedChainId, OrderKind, QuoteResults } from "@cowprotocol/cow-sdk";
import { ViemAdapter } from "@cowprotocol/sdk-viem-adapter";
import { createModuleLogger } from "../../logger/index.js";
import { web3Provider } from "../web3.provider.js";
import { Quote, QuoteInNativeTokenParams, SwapProvider, SwapWithRefundParams } from "../swap.provider.interface.js";
import { Hex } from "viem";
import { ChainId } from "../../types.js";
import { RelayerConfig } from "../../config/config.js";
import { QuoterError } from "../../exceptions/base.exception.js";

function Cow() {};
const logger = createModuleLogger(Cow);

export type CowQuote = {
  num: bigint;
  den: bigint;
  path: (string | number)[];
};

export class CowProvider implements SwapProvider {
  private sdk: Map<SupportedChainId, TradingSdk>;
  private ethDecimals: number = 18;
  private vaultRelayerContract: Address = "0xC92E8bdf79f0507f65a392b0ab4667716BFE0110"; //TODO this contract could be different per chain

  constructor() {
    this.sdk = new Map();
  }

  /**
   * Read-only adapter: quotes never need the relayer's key, so it is not
   * handed to the CoW SDK (a third-party dependency) at all.
   */
  private async createAdapter(chainId: ChainId) {
    const viemClient = await web3Provider.client(chainId);
    return new ViemAdapter({ provider: viemClient });
  }

  async quoteNativeToken({chainId, tokenAddress, amount}: QuoteInNativeTokenParams): Promise<Quote> {
    try {
      await this.createSdkForChain(chainId);

      const quoteResults = await this.generateEthQuote(chainId, tokenAddress, amount);

      logger.debug('CoW SDK quote response', { quoteResults });

      if (!quoteResults?.quoteResponse?.quote?.sellAmount || !quoteResults?.quoteResponse?.quote?.buyAmount) {
        logger.error('Invalid quote response structure', { quoteResults });
        throw QuoterError.cowQuoterError({ message: 'Invalid quote response from CoW SDK', quoteResults});
      }

      const tokenAmount = BigInt(quoteResults.quoteResponse.quote.sellAmount);
      const ethAmount = BigInt(quoteResults.quoteResponse.quote.buyAmount);
      
      logger.debug('CoW Protocol native price response', { 
        tokenAmount: tokenAmount.toString(),
        ethAmount: ethAmount.toString()
      });

      const tokenDecimals = await this.getTokenDecimals(tokenAddress, chainId);

      return {
        valueIn: { amount: tokenAmount, decimals: tokenDecimals },
        valueOut: { amount: ethAmount, decimals: this.ethDecimals },
        path: ["cow_protocol"] // TODO this is supposed to be the optional multihop path with fees and stuff
        }; 
    } catch(error) {
      const errorMsg = `CoW SDK request failed: ${error}`;
      logger.error(errorMsg, {error});
      throw QuoterError.cowQuoterError({error});
    } 
  }


  /**
   * Not supported: this path was never finished (it sells a wei amount as a
   * token amount, doesn't await the approval, sets no receiver and skips the
   * fee receiver) and the provider no longer holds a signer. Swaps go through
   * Uniswap; rewrite this before wiring CoW swaps in
   * (the old implementation is in git history).
   */
  async swapExactInputForWeth(_params: SwapWithRefundParams): Promise<Hex> {
    throw QuoterError.cowQuoterError({ message: "CoW swaps are not supported" });
  }

  private async generateEthQuote(chainId: ChainId, token: Address,  amount: bigint): Promise<QuoteResults> {
    const sellTokenDecimals = await this.getTokenDecimals(token, chainId);
    const supportedChainId = this.getSupportedChainId(chainId);

    logger.debug('Fetching CoW Protocol native price', { 
      supportedChainId,
      address: token,
      amount: amount.toString(),
      sellTokenDecimals
    });

    const sdk = this.sdk.get(supportedChainId)!; 

    // Quote-only: no signer. The owner is only the address quoted for, so the
    // public fee receiver address is used.
    const owner = await new RelayerConfig().chain(chainId).feeReceiverAddress();
    const tradeParameters = {
        owner,
        kind: OrderKind.SELL,
        sellToken: token,
        buyToken: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address,
        amount: amount.toString(),
        sellTokenDecimals,
        buyTokenDecimals: this.ethDecimals
    };

    logger.debug('Calling CoW SDK with parameters', { tradeParameters });

    return sdk.getQuoteOnly(tradeParameters);
  }

  private getSupportedChainId(chainId: ChainId): SupportedChainId {
    if (Object.values(SupportedChainId).includes(chainId as SupportedChainId)) {
      return chainId as SupportedChainId;
    } 
    logger.error(`call to cow-quoter with unsupported chain id: ${chainId}`)
    throw QuoterError.chainNotSupported(`Unsupported chainId ${chainId}`);
  }

  private async getTokenDecimals(address: Address, chainId: ChainId): Promise<number> {
    const client = await web3Provider.client(chainId);
    let decimals: Promise<number> | undefined = undefined;
    try {
      decimals = await client.readContract({
        address,
        abi: [{
          name: 'decimals',
          type: 'function',
          stateMutability: 'view',
          outputs: [{ type: 'uint8' }],
        }],
        functionName: "decimals"
      }) as Promise<number>;
    } catch(e) {
      logger.warn(e)
    }
    
    return decimals || this.ethDecimals; // default to 18 decimals for unknown tokens
  }

  private async createSdkForChain(chainId: ChainId) {
    const adapter = await this.createAdapter(chainId);
    const supportedChainId = this.getSupportedChainId(chainId);
    
    if (this.sdk.get(supportedChainId) === undefined) {
      this.sdk.set(
        supportedChainId, 
        new TradingSdk(
        {
          chainId: supportedChainId,
          appCode: 'privacy-pools-relayer'
        }, 
        {}, 
        adapter
        )
      )
    } 
  }
}

export const cowProvider = new CowProvider();
