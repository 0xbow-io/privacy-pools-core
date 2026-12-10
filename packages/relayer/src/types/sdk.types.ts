import {
  Address,
  Withdrawal,
  WithdrawalProof,
} from "@0xbow/privacy-pools-core-sdk";
import type { TransactionReceipt } from "viem";
import { WithdrawalPayload } from "../interfaces/relayer/request.js";

/** The Entrypoint's on-chain configuration for an asset (`Entrypoint.assetConfig`). */
export interface EntrypointAssetConfig {
  pool: Address;
  minimumDepositAmount: bigint;
  vettingFeeBPS: bigint;
  maxRelayFeeBPS: bigint;
}

export interface SdkProviderInterface {
  verifyWithdrawal(withdrawalPayload: WithdrawalProof): Promise<boolean>;
  broadcastWithdrawal(
    withdrawalPayload: WithdrawalPayload,
    chainId: number,
  ): Promise<{ hash: string; receipt: TransactionReceipt }>;
  calculateContext(withdrawal: Withdrawal, scope: bigint): string;
  scopeData(
    scope: bigint,
    chainId: number,
  ): Promise<{ poolAddress: Address; assetAddress: Address }>;
  getAssetConfig(
    chainId: number,
    assetAddress: Address,
  ): Promise<EntrypointAssetConfig>;
}
