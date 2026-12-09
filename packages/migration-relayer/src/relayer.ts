import {
  createPublicClient,
  createWalletClient,
  http,
  nonceManager,
  type Address,
  type Hash,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainConfig, RelayerConfig } from "./config.js";
import { InvalidCalldata, validateMigrationBatch } from "./validator.js";
import { logger, redact } from "./logger.js";

export interface MigrateTx {
  txId: number;
  chainId: number;
  to: Address;
  callData: Hex;
}

/**
 * Response shape the v1 site's migrationRelayerClient expects. `supertxHash`
 * keeps the name the previous (Biconomy) relayer used so the site needs no
 * change; here it is the plain transaction hash.
 */
export interface MigrateResult {
  success: string[];
  failed: string[];
  tracking: Record<string, { supertxHash: Hash }>;
  errors: Record<string, string>;
}

export type MigrationStatus = "PENDING" | "MINING" | "MINED_SUCCESS" | "FAILED";

export interface StatusResult {
  status: MigrationStatus;
  error: string | null;
  txHash: Hash | null;
}

/** The chain operations the relayer needs. Abstracted so tests run without a node. */
export interface ChainClient {
  estimateGas(args: {
    account: Address;
    to: Address;
    data: Hex;
  }): Promise<bigint>;
  estimateFeesPerGas(): Promise<{
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }>;
  sendTransaction(args: {
    to: Address;
    data: Hex;
    gas: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }): Promise<Hash>;
  getBalance(address: Address): Promise<bigint>;
  getReceiptStatus(hash: Hash): Promise<"success" | "reverted" | null>;
  isKnownTransaction(hash: Hash): Promise<boolean>;
}

export class UnsupportedChain extends Error {
  override name = "UnsupportedChain";
}

export class RequestTooLarge extends Error {
  override name = "RequestTooLarge";
}

export const viemChainClient = (
  chain: ChainConfig,
  account: PrivateKeyAccount,
): ChainClient => {
  const transport = http(chain.rpcUrl, { retryCount: 2, timeout: 15_000 });
  const pub = createPublicClient({ transport });
  const wallet = createWalletClient({ account, transport });
  return {
    estimateGas: ({ account: from, to, data }) =>
      pub.estimateGas({ account: from, to, data }),
    estimateFeesPerGas: async () => {
      const fees = await pub.estimateFeesPerGas();
      return {
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      };
    },
    sendTransaction: (args) =>
      wallet.sendTransaction({ ...args, chain: null, account }),
    getBalance: (address) => pub.getBalance({ address }),
    getReceiptStatus: async (hash) => {
      try {
        return (await pub.getTransactionReceipt({ hash })).status;
      } catch {
        return null;
      }
    },
    isKnownTransaction: async (hash) => {
      try {
        await pub.getTransaction({ hash });
        return true;
      } catch {
        return false;
      }
    },
  };
};

/** Gas headroom over the estimate, in percent. */
const GAS_BUFFER_PCT = 20n;

export class MigrationRelayer {
  readonly address: Address;
  private readonly clients = new Map<number, ChainClient>();

  constructor(
    private readonly config: RelayerConfig,
    clientFactory: (
      chain: ChainConfig,
      account: PrivateKeyAccount,
    ) => ChainClient = viemChainClient,
  ) {
    const account = privateKeyToAccount(config.privateKey, { nonceManager });
    this.address = account.address;
    for (const chain of config.chains.values())
      this.clients.set(chain.chainId, clientFactory(chain, account));
  }

  /**
   * Validates every batch first and refuses the whole request if any is
   * malformed (a caller bug, not a chain condition). Valid batches are then
   * simulated and sent one at a time so the sender's nonces stay in order.
   */
  async migrate(txs: MigrateTx[]): Promise<MigrateResult> {
    if (txs.length > this.config.maxBatchesPerRequest) {
      throw new RequestTooLarge(
        `at most ${this.config.maxBatchesPerRequest} batches per request`,
      );
    }
    for (const tx of txs) {
      const chain = this.config.chains.get(tx.chainId);
      if (!chain)
        throw new UnsupportedChain(`chain ${tx.chainId} is not supported`);
      try {
        validateMigrationBatch(tx, chain, this.config.maxCallsPerBatch);
      } catch (e) {
        throw new InvalidCalldata(`txId ${tx.txId}: ${(e as Error).message}`);
      }
    }

    const result: MigrateResult = {
      success: [],
      failed: [],
      tracking: {},
      errors: {},
    };
    for (const tx of txs) {
      const txId = String(tx.txId);
      try {
        const hash = await this.send(tx);
        result.success.push(txId);
        result.tracking[txId] = { supertxHash: hash };
        logger.info("migration sent", { chainId: tx.chainId });
      } catch (e) {
        const reason = e instanceof RelayRefused ? e.message : "send failed";
        result.failed.push(txId);
        result.errors[txId] = reason;
        logger.error("migration not sent", {
          chainId: tx.chainId,
          reason,
          detail: redact(e),
        });
      }
    }
    return result;
  }

  private async send(tx: MigrateTx): Promise<Hash> {
    const chain = this.config.chains.get(tx.chainId) as ChainConfig;
    const client = this.clients.get(tx.chainId) as ChainClient;

    let gas: bigint;
    try {
      gas = await client.estimateGas({
        account: this.address,
        to: tx.to,
        data: tx.callData,
      });
    } catch (e) {
      // A revert here means the proofs or roots are stale or the notes are
      // already spent. Nothing is broadcast and no gas is spent.
      throw new RelayRefused("simulation reverted", { cause: e });
    }

    const fees = await client.estimateFeesPerGas();
    if (
      chain.maxFeePerGasWei !== undefined &&
      fees.maxFeePerGas > chain.maxFeePerGasWei
    ) {
      throw new RelayRefused(
        "gas price is above the configured cap, try again later",
      );
    }

    const hash = await client.sendTransaction({
      to: tx.to,
      data: tx.callData,
      gas: (gas * (100n + GAS_BUFFER_PCT)) / 100n,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });

    if (chain.minBalanceWei !== undefined) {
      client
        .getBalance(this.address)
        .then((balance) => {
          if (balance < (chain.minBalanceWei as bigint)) {
            logger.warn("LOW_BALANCE", {
              chainId: chain.chainId,
              address: this.address,
              balance: balance.toString(),
            });
          }
        })
        .catch(() => undefined);
    }
    return hash;
  }

  /**
   * Status by hash. The hash does not say which chain it is on, so every
   * configured chain is asked; chains are few and these are cheap reads.
   */
  async status(hash: Hash): Promise<StatusResult> {
    let seen = false;
    for (const client of this.clients.values()) {
      const receipt = await client.getReceiptStatus(hash);
      if (receipt === "success")
        return { status: "MINED_SUCCESS", error: null, txHash: hash };
      if (receipt === "reverted")
        return {
          status: "FAILED",
          error: "transaction reverted",
          txHash: hash,
        };
      if (!seen && (await client.isKnownTransaction(hash))) seen = true;
    }
    return {
      status: seen ? "MINING" : "PENDING",
      error: null,
      txHash: seen ? hash : null,
    };
  }
}

/** A refusal whose message is safe to return to the caller. */
export class RelayRefused extends Error {
  override name = "RelayRefused";
}
