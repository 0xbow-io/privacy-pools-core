import { WithdrawalPayload } from "../interfaces/relayer/request.js";

export interface RelayerDatabase {
  initialized: boolean;
  createNewRequest(
    requestId: string,
    timestamp: number,
    req: WithdrawalPayload,
  ): Promise<void>;
  updateBroadcastedRequest(requestId: string, txHash: string): Promise<void>;
  updateFailedRequest(requestId: string, errorMessage: string): Promise<void>;
  /** Records that a relay for this nullifier was mined and reverted. */
  recordRelayRevert(chainId: number, nullifierHash: string, timestamp: number): Promise<void>;
  /** Counts reverted relays for this nullifier since `since` (ms timestamp). */
  countRelayReverts(chainId: number, nullifierHash: string, since: number): Promise<number>;
  /** Deletes stored requests and revert records older than `before` (ms timestamp). */
  pruneOlderThan(before: number): Promise<{ requests: number; reverts: number }>;
}
