import { Chain, createPublicClient, createWalletClient, Hex, http, PublicClient, verifyTypedData, WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CONFIG,
  getSignerPrivateKey
} from "../config/index.js";
import { FeeCommitment } from "../interfaces/relayer/common.js";
import { createChainObject } from "../utils.js";
import { Erc5564AnnouncerAbi, formatWithdrawProof, StealthAnnouncement, StealthRelayerAbi } from "../stealth.js";
import { Withdrawal, WithdrawalProof } from "@0xbow/privacy-pools-core-sdk";

interface IWeb3Provider {
  client(chainId: number): PublicClient;
  getGasPrice(chainId: number): Promise<bigint>;
}

const domain = (chainId: number) => ({
  name: "Privacy Pools Relayer",
  version: "1",
  chainId,
} as const);

const RelayerCommitmentTypes = {
  RelayerCommitment: [
    { name: "withdrawalData", type: "bytes" },
    { name: "asset", type: "address" },
    { name: "expiration", type: "uint256" },
    { name: "amount", type: "uint256" },
    { name: "extraGas", type: "bool" },
  ]
} as const;

/**
 * Class representing the provider for interacting with several chains
 */
export class Web3Provider implements IWeb3Provider {
  chains: { [key: number]: Chain; };
  clients: { [key: number]: PublicClient; };
  signers: { [key: number]: WalletClient; };

  constructor() {
    this.chains = Object.fromEntries(CONFIG.chains.map(chainConfig => {
      return [chainConfig.chain_id, createChainObject(chainConfig)];
    }));
    this.clients = Object.fromEntries(Object.entries(this.chains).map(([chainId, chain]) => {
      return [
        chainId,
        createPublicClient({
          chain,
          transport: http(chain.rpcUrls.default.http[0])
        })];
    }));
    this.signers = Object.fromEntries(Object.entries(this.chains).map(([chainId, chain]) => {
      const account = privateKeyToAccount(getSignerPrivateKey(Number(chainId)) as `0x${string}`);
      return [
        Number(chainId),
        createWalletClient({
          account,
          chain,
          transport: http(chain.rpcUrls.default.http[0])
        })];
    }));

  }

  client(chainId: number): PublicClient {
    const client = this.clients[chainId];
    if (client === undefined) {
      throw Error(`Web3ProviderError::UnsupportedChainId(${chainId})`);
    }
    else return client;
  }

  signer(chainId: number): WalletClient {
    const signer = this.signers[chainId];
    if (signer === undefined) {
      throw Error(`Web3ProviderError::UnsupportedChainId(${chainId})`);
    }
    else return signer;
  }

  async getGasPrice(chainId: number): Promise<bigint> {
    return await this.client(chainId).getGasPrice();
  }

  async signRelayerCommitment(chainId: number, commitment: Omit<FeeCommitment, 'signedRelayerCommitment'>) {
    const signer = privateKeyToAccount(getSignerPrivateKey(chainId) as Hex);
    const { withdrawalData, expiration, extraGas, amount, asset } = commitment;
    return signer.signTypedData({
      domain: domain(chainId),
      types: RelayerCommitmentTypes,
      primaryType: 'RelayerCommitment',
      message: {
        withdrawalData,
        asset,
        amount,
        extraGas,
        expiration: BigInt(expiration)
      }
    });
  }

  async verifyRelayerCommitment(chainId: number, commitment: FeeCommitment): Promise<boolean> {
    const signer = privateKeyToAccount(getSignerPrivateKey(chainId) as Hex);
    const { withdrawalData, asset, expiration, amount, extraGas, signedRelayerCommitment } = commitment;
    return verifyTypedData({
      address: signer.address,
      domain: domain(chainId),
      types: RelayerCommitmentTypes,
      primaryType: 'RelayerCommitment',
      message: {
        withdrawalData,
        asset,
        amount,
        extraGas,
        expiration: BigInt(expiration)
      },
      signature: signedRelayerCommitment
    });
  }

  /**
   * Stealth path, one tx: relay through the StealthRelayer periphery, which announces in the same tx.
   */
  async relayAndAnnounce(
    chainId: number,
    stealthRelayer: Hex,
    withdrawal: Withdrawal,
    proof: WithdrawalProof,
    scope: bigint,
  ): Promise<{ hash: Hex }> {
    const signer = this.signer(chainId);
    const { request } = await this.client(chainId).simulateContract({
      address: stealthRelayer,
      abi: StealthRelayerAbi,
      functionName: "relayAndAnnounce",
      account: signer.account!,
      args: [withdrawal as { processooor: Hex; data: Hex }, formatWithdrawProof(proof as never), scope],
    });
    const hash = await signer.writeContract(request);
    return { hash };
  }

  /**
   * Stealth path, two txs: announce a withdrawal that was already relayed through the Entrypoint.
   */
  async announce(chainId: number, announcer: Hex, stealthAddress: Hex, a: StealthAnnouncement): Promise<{ hash: Hex }> {
    const signer = this.signer(chainId);
    const { request } = await this.client(chainId).simulateContract({
      address: announcer,
      abi: Erc5564AnnouncerAbi,
      functionName: "announce",
      account: signer.account!,
      args: [a.schemeId, stealthAddress, a.ephemeralPubKey, a.metadata],
    });
    const hash = await signer.writeContract(request);
    return { hash };
  }

}
