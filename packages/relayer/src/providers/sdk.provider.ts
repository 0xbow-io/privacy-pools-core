/**
 * Provides an interface to interact with the Privacy Pool SDK.
 */

import {
  bigintToHex,
  calculateContext,
  Circuits,
  ContractInteractionsService,
  PrivacyPoolSDK,
  SDKError,
  Withdrawal,
  WithdrawalProof,
  type Hash,
} from "@0xbow/privacy-pools-core-sdk";
import type { Account, Chain, Client, ContractFunctionArgs, PublicActions, RpcSchema, Transport, WalletActions } from "viem";
import { Address, createWalletClient, encodeFunctionData, Hex, http, publicActions, TransactionReceipt, WaitForTransactionReceiptTimeoutError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { abi as EntrypointRelayAbi, assetConfigAbi } from "../abis/entrypoint.abi.js";
import { RelayerConfig } from "../config/index.js";
import { web3Provider } from "./web3.provider.js";
import { BlockchainError, ConfigError, RelayerError, SdkError, WithdrawalValidationError } from "../exceptions/base.exception.js";
import { createModuleLogger } from "../logger/index.js";
import { privatePendingNonce, privateTxWaitMs } from "./privateTx.js";
import { WithdrawalPayload } from "../interfaces/relayer/request.js";
import { ChainId } from "../types.js";
import { EntrypointAssetConfig } from "../types/sdk.types.js";
import { SdkProviderInterface } from "../types/sdk.types.js";
import { createChainObjectFromBrandedChainId } from "../utils.js";
import { safeChainErrorMessage } from "../redact.js";

/** Buffer over the gas estimate for the relay transaction, in percent. */
export const RELAY_GAS_BUFFER_PCT = 120n;
/**
 * Upper bound on relay gas. A typical relay uses 450k–650k gas (the quote prices
 * 650k); anything far above means an expensive recipient the fee doesn't cover.
 */
export const MAX_RELAY_GAS = 1_200_000n;

/**
 * A Viem type that represents a WalletClient that is extended with PublicActions
 *
 */
export type WalletPublicClient<
  transport extends Transport = Transport,
  chain extends Chain | undefined = Chain | undefined,
  account extends Account | undefined = Account | undefined,
> = Client<
  transport,
  chain,
  account,
  RpcSchema,
  PublicActions<transport, chain, account> & WalletActions<chain, account>
>;


/** How long an on-chain asset config is served from cache. It only changes on owner action. */
const ASSET_CONFIG_CACHE_TTL_MS = 60_000;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Class representing the SDK provider for interacting with Privacy Pool SDK.
 */
export class SdkProvider implements SdkProviderInterface {
  /** Instance of the PrivacyPoolSDK. */
  private sdk: PrivacyPoolSDK;
  // `notRegistered` caches the negative answer too, so probing an asset with no
  // pool (e.g. via /details) doesn't cost an RPC call every time.
  private assetConfigCache: Map<string, { config?: EntrypointAssetConfig; notRegistered?: string; fetchedAt: number; }>;

  /**
   * Initializes a new instance of the SDK provider.
   */
  constructor() {
    this.sdk = new PrivacyPoolSDK(new Circuits({ browser: false }));
    this.assetConfigCache = new Map();
  }

  async getSigner(chainId: ChainId): Promise<WalletPublicClient> {
    const config = new RelayerConfig().chain(chainId);
    const chainObject = await createChainObjectFromBrandedChainId(chainId);
    const rpcUrl = await config.rpc_url();
    const signerPrivateKey = await config.signerPrivateKey();
    return createWalletClient({
      chain: chainObject,
      transport: http(rpcUrl),
      account: privateKeyToAccount(signerPrivateKey),
    })
      .extend(publicActions);
  }

  /**
   * Gets the contract interactions service for a specific chain.
   * 
   * @param {number} chainId - The chain ID.
   * @returns {ContractInteractionsService} - The contract interactions service for the specified chain.
   * @throws {RelayerError} - If the chain is not supported.
   */
  private async getContractsForChain(chainId: ChainId): Promise<ContractInteractionsService> {
    const config = new RelayerConfig().chain(chainId);
    const chainObject = await createChainObjectFromBrandedChainId(chainId);
    const rpcUrl = await config.rpc_url();
    const entrypointAddress = await config.entrypointAddress();
    const signerPrivateKey = await config.signerPrivateKey();

    // Create contract instance
    const contracts = this.sdk.createContractInstance(
      rpcUrl,
      chainObject,
      entrypointAddress,
      signerPrivateKey,
    );

    if (!contracts) {
      throw ConfigError.default(`Chain with ID ${chainId} not supported.`);
    }
    return contracts;
  }

  /**
   * Verifies a withdrawal proof.
   *
   * @param {WithdrawalProof} withdrawalPayload - The withdrawal proof payload.
   * @returns {Promise<boolean>} - A promise resolving to a boolean indicating verification success.
   */
  async verifyWithdrawal(withdrawalPayload: WithdrawalProof): Promise<boolean> {
    return await this.sdk.verifyWithdrawal(withdrawalPayload);
  }

  /**
   * Broadcasts a withdrawal transaction.
   *
   * @param {WithdrawalPayload} withdrawalPayload - The withdrawal payload.
   * @param {number} chainId - The chain ID to broadcast on.
   * @returns {Promise<{ hash: string }>} - A promise resolving to an object containing the transaction hash.
   */
  async broadcastWithdrawal(
    withdrawalPayload: WithdrawalPayload,
    chainId: ChainId,
  ): Promise<{ hash: string; receipt: TransactionReceipt; }> {
    const config = new RelayerConfig().chain(chainId);

    const { withdrawal, proof, scope } = withdrawalPayload;
    const formattedProof = formatProof(proof);
    const signer = await this.getSigner(chainId);
    const entrypointAddress = await config.entrypointAddress();

    const call = {
      address: entrypointAddress,
      abi: EntrypointRelayAbi,
      functionName: "relay",
      account: signer.account,
      // formatProof yields hex strings; viem encodes them as uint256 at runtime.
      args: [withdrawal, formattedProof, scope] as unknown as RelayArgs,
    } as const;

    // Simulate with the exact gas limit the transaction will carry. A recipient
    // contract (native pools call it with all remaining gas) could otherwise
    // pass an unbounded simulation and revert on-chain by checking gasleft(),
    // leaving the note unspent and the relayer paying for the failed tx.
    const estimatedGas = await signer.estimateContractGas(call);
    const gasLimit = estimatedGas * RELAY_GAS_BUFFER_PCT / 100n;
    if (gasLimit > MAX_RELAY_GAS) {
      throw WithdrawalValidationError.relayGasTooHigh(
        `Relay needs ${gasLimit} gas (estimated ${estimatedGas}), above the ${MAX_RELAY_GAS} limit`,
      );
    }

    const { request } = await signer.simulateContract({ ...call, gas: gasLimit });

    const privateRpcUrl = await config.private_tx_rpc_url();
    if (privateRpcUrl !== undefined) {
      return this.sendRelayPrivately(signer, privateRpcUrl, entrypointAddress, call.args, gasLimit);
    }

    const hash = await signer.writeContract({ ...request, gas: gasLimit });

    let receipt: TransactionReceipt;
    try {
      receipt = await signer.waitForTransactionReceipt({ hash });
    } catch (error) {
      // Sent but unconfirmed: hand back the hash so the client can check it
      // instead of retrying a withdrawal that may still land.
      throw BlockchainError.txPending({ hash, message: safeChainErrorMessage(error) });
    }

    return { hash, receipt };

  }

  /**
   * Sends a simulated relay through the revert-protected private RPC and waits
   * for it. The RPC never includes a relay that would revert; after its
   * blockRange it drops it, which is reported as TRANSACTION_NOT_INCLUDED.
   * Reads (nonce fallback, receipts) still use the public RPC.
   */
  protected async sendRelayPrivately(
    signer: WalletPublicClient,
    privateRpcUrl: string,
    entrypointAddress: Address,
    args: readonly unknown[],
    gasLimit: bigint,
  ): Promise<{ hash: Hex; receipt: TransactionReceipt; }> {
    const account = signer.account;
    if (account?.type !== "local") {
      throw ConfigError.default("The private relay route needs a local signer account");
    }

    // Public nodes can't see pending private transactions, so a second relay
    // would reuse their nonce. The private RPC counts them in a signed query.
    const publicNonce = await signer.getTransactionCount({ address: account.address, blockTag: "pending" });
    let nonce = publicNonce;
    try {
      nonce = Math.max(publicNonce, await privatePendingNonce(privateRpcUrl, account));
    } catch (error) {
      createModuleLogger(this).warn("Private RPC nonce lookup failed; using the public pending nonce", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const prepared = await signer.prepareTransactionRequest({
      account,
      chain: signer.chain,
      to: entrypointAddress,
      data: encodeFunctionData({ abi: EntrypointRelayAbi, functionName: "relay", args: args as never }),
      gas: gasLimit,
      nonce,
    });
    const serializedTransaction = await signer.signTransaction(prepared as never);

    const privateClient = createWalletClient({ chain: signer.chain, transport: http(privateRpcUrl) });
    const hash = await privateClient.sendRawTransaction({ serializedTransaction });

    try {
      const receipt = await signer.waitForTransactionReceipt({ hash, timeout: privateTxWaitMs(privateRpcUrl) });
      return { hash, receipt };
    } catch (error) {
      if (!(error instanceof WaitForTransactionReceiptTimeoutError)) throw error;
      // One last look before declaring it dropped.
      const receipt = await signer.getTransactionReceipt({ hash }).catch(() => undefined);
      if (receipt) return { hash, receipt };
      throw BlockchainError.txNotIncluded({ hash });
    }
  }

  /**
   * Calculates the context for a withdrawal.
   *
   * @param {Withdrawal} withdrawal - The withdrawal object.
   * @param {bigint} scope - The scope value.
   * @returns {string} - The calculated context.
   */
  calculateContext(withdrawal: Withdrawal, scope: bigint): string {
    return calculateContext(withdrawal, scope as Hash);
  }

  /**
   * Fetches the on-chain asset configuration from the Entrypoint (pool address,
   * minimum deposit, vetting fee and max relay fee), cached for a short TTL.
   *
   * @param {ChainId} chainId - The chain ID.
   * @param {Address} assetAddress - The asset contract address.
   * @returns {Promise<EntrypointAssetConfig>} - The Entrypoint's config for the asset.
   */
  async getAssetConfig(
    chainId: ChainId,
    assetAddress: Address,
  ): Promise<EntrypointAssetConfig> {
    const cacheKey = `${chainId}:${assetAddress.toLowerCase()}`;
    const cached = this.assetConfigCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < ASSET_CONFIG_CACHE_TTL_MS) {
      if (cached.notRegistered !== undefined) {
        throw SdkError.assetNotRegistered(cached.notRegistered);
      }
      return cached.config!;
    }

    const chainConfig = new RelayerConfig().chain(chainId);
    const entrypointAddress = await chainConfig.entrypointAddress();
    const client = await web3Provider.client(chainId);

    let pool: Address, minimumDepositAmount: bigint, vettingFeeBPS: bigint, maxRelayFeeBPS: bigint;
    try {
      [pool, minimumDepositAmount, vettingFeeBPS, maxRelayFeeBPS] = await client.readContract({
        address: entrypointAddress,
        abi: assetConfigAbi,
        functionName: "assetConfig",
        args: [assetAddress],
      });
    } catch (error) {
      // Chain errors embed the RPC URL (and its API key) in their message.
      throw SdkError.assetConfigError(new Error(safeChainErrorMessage(error)));
    }

    // An unregistered asset resolves to an all-zero config; surface it instead of
    // letting a maxRelayFeeBPS of 0 reject every fee downstream.
    if (pool === ZERO_ADDRESS) {
      const details = `Asset ${assetAddress} is not registered on Entrypoint ${entrypointAddress}`;
      this.assetConfigCache.set(cacheKey, { notRegistered: details, fetchedAt: Date.now() });
      throw SdkError.assetNotRegistered(details);
    }

    const config: EntrypointAssetConfig = { pool, minimumDepositAmount, vettingFeeBPS, maxRelayFeeBPS };
    this.assetConfigCache.set(cacheKey, { config, fetchedAt: Date.now() });
    return config;
  }

  /**
   * Converts a scope value to an asset address.
   *
   * @param {bigint} scope - The scope value.
   * @param {ChainId} chainId - The chain ID.
   * @returns {Promise<{ poolAddress: Address; assetAddress: Address; }>} - A promise resolving to the asset address.
   */
  async scopeData(
    scope: bigint,
    chainId: ChainId,
  ): Promise<{ poolAddress: Address; assetAddress: Address; }> {
    try {
      const contracts = await this.getContractsForChain(chainId);
      const data = await contracts.getScopeData(scope);
      return data;
    } catch (error) {
      // JSON.stringify gave "{}" for Errors and threw on bigints, hiding the
      // cause; raw messages embed the RPC URL. Keep a short, redacted summary.
      const message = safeChainErrorMessage(error);
      if (error instanceof SDKError) {
        throw SdkError.scopeDataError(new Error(message));
      }
      throw RelayerError.unknown(`Failed to read scope data: ${message}`);
    }
  }
}


type RelayArgs = ContractFunctionArgs<typeof EntrypointRelayAbi, "nonpayable", "relay">;

export function formatProof(proof: WithdrawalProof) {
  return {
    pA: [
      bigintToHex(proof.proof.pi_a?.[0]),
      bigintToHex(proof.proof.pi_a?.[1]),
    ],
    pB: [
      [
        bigintToHex(proof.proof.pi_b?.[0]?.[1]),
        bigintToHex(proof.proof.pi_b?.[0]?.[0]),
      ],
      [
        bigintToHex(proof.proof.pi_b?.[1]?.[1]),
        bigintToHex(proof.proof.pi_b?.[1]?.[0]),
      ],
    ],
    pC: [
      bigintToHex(proof.proof.pi_c?.[0]),
      bigintToHex(proof.proof.pi_c?.[1]),
    ],
    pubSignals: proof.publicSignals.map(bigintToHex),
  };
}

export const sdkProvider = new SdkProvider();
