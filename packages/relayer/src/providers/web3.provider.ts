import { createPublicClient, createWalletClient, Hex, http, PublicClient, TransactionReceipt, verifyTypedData, WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { RelayerConfig } from "../config/index.js";
import { FeeCommitment } from "../interfaces/relayer/common.js";
import { ChainId } from "../types.js";
import { createChainObjectFromBrandedChainId } from "../utils.js";
import { Erc5564AnnouncerAbi, formatWithdrawProof, StealthAnnouncement, StealthRelayerAbi } from "../stealth.js";
import { Withdrawal, WithdrawalProof } from "@0xbow/privacy-pools-core-sdk";

interface IWeb3Provider {
  client(chainId: ChainId): Promise<PublicClient>;
  getGasPrice(chainId: ChainId): Promise<bigint>;
}

const domain = (chainId: ChainId) => ({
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
  constructor() { }

  /*
   * Create a Client object for a specific chainId
   *
   **/
  async client(chainId: ChainId): Promise<PublicClient> {
    const chain = await createChainObjectFromBrandedChainId(chainId);
    const client = createPublicClient({
      chain,
      transport: http(chain.rpcUrls.default.http[0])
    });
    if (client === undefined) {
      throw Error(`Web3ProviderError::UnsupportedChainId(${chainId})`);
    }
    else return client;
  }

  async signer(chainId: ChainId): Promise<WalletClient> {
    const config = new RelayerConfig().chain(chainId);
    const chainObject = await createChainObjectFromBrandedChainId(chainId);
    const pkey = await config.signerPrivateKey();
    const account = privateKeyToAccount(pkey);
    const signer = createWalletClient({
      account,
      chain: chainObject,
      transport: http(chainObject.rpcUrls.default.http[0])
    });
    if (signer === undefined) {
      throw Error(`Web3ProviderError::UnsupportedChainId(${chainId})`);
    }
    else return signer;
  }

  async getGasPrice(chainId: ChainId): Promise<bigint> {
    const client = await this.client(chainId);
    return client.getGasPrice();
  }

  async signRelayerCommitment(chainId: ChainId, commitment: Omit<FeeCommitment, 'signedRelayerCommitment'>) {
    const chain = new RelayerConfig().chain(chainId);
    const pkey = await chain.signerPrivateKey();
    const signer = privateKeyToAccount(pkey);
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

  async verifyRelayerCommitment(chainId: ChainId, commitment: FeeCommitment): Promise<boolean> {
    const chain = new RelayerConfig().chain(chainId);
    const pkey = await chain.signerPrivateKey();
    const signer = privateKeyToAccount(pkey);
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
    chainId: ChainId,
    stealthRelayer: Hex,
    withdrawal: Withdrawal,
    proof: WithdrawalProof,
    scope: bigint,
  ): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
    const [signer, client] = await Promise.all([this.signer(chainId), this.client(chainId)]);
    const { request } = await client.simulateContract({
      address: stealthRelayer,
      abi: StealthRelayerAbi,
      functionName: "relayAndAnnounce",
      account: signer.account!,
      args: [withdrawal as { processooor: Hex; data: Hex }, formatWithdrawProof(proof as never), scope],
    });
    const hash = await signer.writeContract(request);
    const receipt = await client.waitForTransactionReceipt({ hash });
    return { hash, receipt };
  }

  /**
   * Stealth path, two txs: announce a withdrawal that was already relayed through the Entrypoint.
   */
  async announce(chainId: ChainId, announcer: Hex, stealthAddress: Hex, a: StealthAnnouncement): Promise<{ hash: Hex }> {
    const [signer, client] = await Promise.all([this.signer(chainId), this.client(chainId)]);
    const { request } = await client.simulateContract({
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

export const web3Provider = new Web3Provider();
