import {
  BaseError,
  createPublicClient,
  ExecutionRevertedError,
  http,
  HttpRequestError,
  LimitExceededRpcError,
  TimeoutError,
  keccak256,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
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

/**
 * The chain operations the relayer needs. Abstracted so tests run without a
 * node. Lookups return null for "not found" and throw for RPC failures, so an
 * outage is never mistaken for a transaction that does not exist.
 */
export interface ChainClient {
  /** Simulates against the pending block, so our own unmined sends count. */
  estimateGas(args: {
    account: Address;
    to: Address;
    data: Hex;
  }): Promise<bigint>;
  estimateFeesPerGas(): Promise<{
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    baseFeePerGas: bigint;
  }>;
  getPendingNonce(address: Address): Promise<number>;
  getLatestNonce(address: Address): Promise<number>;
  /** Signs locally, so the hash is known before anything is broadcast. */
  signTransaction(args: {
    to: Address;
    data: Hex;
    gas: bigint;
    nonce: number;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }): Promise<Hex>;
  sendRawTransaction(signed: Hex): Promise<Hash>;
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

/** A refusal whose message is safe to return to the caller. */
export class RelayRefused extends Error {
  override name = "RelayRefused";
}

/** Every configured RPC failed, so the status is unknown (not PENDING). */
export class StatusUnavailable extends Error {
  override name = "StatusUnavailable";
}

/**
 * Why a simulation failed. Only an EVM failure is a revert (stale proofs,
 * spent notes): the caller should rebuild. Anything else, a transport failure
 * or a node-side error like "header not found", "missing trie node" or
 * "internal error", is the RPC, and the caller should just retry.
 */
export type SimulationFailure = "revert" | "network" | "funds";

const REVERT_TEXT =
  /execution reverted|revert|EVM error|invalid opcode|out of gas|stack underflow|bad instruction/i;

export const classifySimulationError = (e: unknown): SimulationFailure => {
  const msg = e instanceof Error ? e.message : String(e);
  if (/insufficient funds/i.test(msg)) return "funds";
  if (e instanceof BaseError) {
    const transport = e.walk(
      (x) =>
        x instanceof HttpRequestError ||
        x instanceof TimeoutError ||
        x instanceof LimitExceededRpcError ||
        (x as { status?: number }).status === 429,
    );
    if (transport) return "network";
    if (e.walk((x) => x instanceof ExecutionRevertedError)) return "revert";
  }
  return REVERT_TEXT.test(msg) ? "revert" : "network";
};

/** Kept for callers that only need the yes/no answer. */
export const isRevert = (e: unknown): boolean =>
  classifySimulationError(e) === "revert";

/** The send collided with another transaction for the same nonce. */
const isNonceConflict = (e: unknown): boolean => {
  const msg = e instanceof Error ? e.message : String(e);
  return /nonce too low|replacement transaction underpriced|nonce has already been used/i.test(
    msg,
  );
};

export const viemChainClient = (
  chain: ChainConfig,
  account: PrivateKeyAccount,
): ChainClient => {
  // Short timeouts: a request may carry several batches and every platform
  // caps the invocation, so a hung RPC must fail fast, not eat the budget.
  const transport = http(chain.rpcUrl, { retryCount: 1, timeout: 8_000 });
  const pub = createPublicClient({ transport });
  return {
    estimateGas: ({ account: from, to, data }) =>
      pub.estimateGas({ account: from, to, data, blockTag: "pending" }),
    estimateFeesPerGas: async () => {
      const [fees, block] = await Promise.all([
        pub.estimateFeesPerGas(),
        pub.getBlock({ blockTag: "latest" }),
      ]);
      return {
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        baseFeePerGas: block.baseFeePerGas ?? 0n,
      };
    },
    getPendingNonce: (address) =>
      pub.getTransactionCount({ address, blockTag: "pending" }),
    getLatestNonce: (address) =>
      pub.getTransactionCount({ address, blockTag: "latest" }),
    signTransaction: (args) =>
      account.signTransaction({
        ...args,
        chainId: chain.chainId,
        type: "eip1559",
      }),
    sendRawTransaction: (signed) =>
      pub.sendRawTransaction({ serializedTransaction: signed }),
    getBalance: (address) => pub.getBalance({ address }),
    getReceiptStatus: async (hash) => {
      try {
        return (await pub.getTransactionReceipt({ hash })).status;
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      }
    },
    isKnownTransaction: async (hash) => {
      try {
        await pub.getTransaction({ hash });
        return true;
      } catch (e) {
        if (e instanceof TransactionNotFoundError) return false;
        throw e;
      }
    },
  };
};

/** Gas headroom over the estimate, in percent. */
const GAS_BUFFER_PCT = 20n;
/** How long a sent batch is remembered, so a retried request is not sent twice. */
const DEDUPE_TTL_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Unmined sends on a chain above which new ones are refused. */
const MAX_UNMINED = 3;
/** Gas one migration withdraw() may use (a real one is about 350k). */
const MAX_GAS_PER_CALL = 800_000n;
/** How long our own last nonce is trusted over the node's pending count. */
const NONCE_MEMORY_MS = 60 * 1000;

export class MigrationRelayer {
  readonly address: Address;
  private readonly clients = new Map<number, ChainClient>();
  /** One send at a time per chain inside this instance, so nonces never interleave. */
  private readonly locks = new Map<number, Promise<unknown>>();
  /** chainId:keccak(calldata) -> hash of the send, for retries after a timeout. */
  private readonly recent = new Map<string, { hash: Hash; at: number }>();
  /** Sends per chain over the last hour (time, withdraw calls), for the gas budget. */
  private readonly sends = new Map<number, { at: number; calls: number }[]>();
  /** Last nonce this instance broadcast per chain, to cover a lagging pending count. */
  private readonly lastNonce = new Map<
    number,
    { nonce: number; at: number; hash: Hash }
  >();

  constructor(
    private readonly config: RelayerConfig,
    clientFactory: (
      chain: ChainConfig,
      account: PrivateKeyAccount,
    ) => ChainClient = viemChainClient,
    private readonly now: () => number = Date.now,
  ) {
    const account = privateKeyToAccount(config.privateKey);
    this.address = account.address;
    for (const chain of config.chains.values())
      this.clients.set(chain.chainId, clientFactory(chain, account));
  }

  /**
   * Validates every batch first and refuses the whole request if any is
   * malformed (a caller bug, not a chain condition). Valid batches are then
   * simulated and sent one at a time.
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
        const hash = await this.withChainLock(tx.chainId, () => this.send(tx));
        result.success.push(txId);
        result.tracking[txId] = { supertxHash: hash };
        logger.info("migration sent", { chainId: tx.chainId });
      } catch (e) {
        const reason = e instanceof RelayRefused ? e.message : reasonFor(e);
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

  private async withChainLock<T>(chainId: number, fn: () => Promise<T>) {
    const prev = this.locks.get(chainId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(
      chainId,
      run.catch(() => undefined),
    );
    return run;
  }

  private async send(tx: MigrateTx): Promise<Hash> {
    const chain = this.config.chains.get(tx.chainId) as ChainConfig;
    const client = this.clients.get(tx.chainId) as ChainClient;
    const now = this.now();

    // A client that timed out and retries the same batch gets the hash of the
    // send that already happened instead of paying for a second one. If that
    // tx is nowhere on the chain (dropped, or the broadcast never arrived),
    // forget it and send again.
    for (const [k, v] of this.recent)
      if (now - v.at > DEDUPE_TTL_MS) this.recent.delete(k);
    const key = `${tx.chainId}:${keccak256(tx.callData)}`;
    const already = this.recent.get(key);
    if (already) {
      let keep: boolean;
      try {
        keep = await reusable(client, already.hash);
      } catch (e) {
        throw new RelayRefused("network unavailable, try again", { cause: e });
      }
      if (keep) return already.hash;
      this.recent.delete(key);
      // That tx was dropped, so its nonce is free again: trust the node.
      this.lastNonce.delete(tx.chainId);
    }

    // A zero-value withdraw can be repeated forever on the same funds (each
    // one re-creates the note), so nothing in the calldata can stop a caller
    // from spending our gas in a loop. The hourly budget bounds that. It counts
    // withdraw() calls, not transactions, because a batch carries up to
    // maxCallsPerBatch of them and gas scales with the calls.
    const calls = validateMigrationBatch(
      tx,
      chain,
      this.config.maxCallsPerBatch,
    );
    const window = (this.sends.get(tx.chainId) ?? []).filter(
      (s) => now - s.at < HOUR_MS,
    );
    this.sends.set(tx.chainId, window);
    const used = window.reduce((n, s) => n + s.calls, 0);
    // One batch larger than the whole budget still goes through when the hour
    // is otherwise unused, so a large holder is never refused forever.
    if (used > 0 && used + calls > chain.maxCallsPerHour) {
      throw new RelayRefused("relayer is busy, try again later");
    }

    let gas: bigint;
    try {
      gas = await client.estimateGas({
        account: this.address,
        to: tx.to,
        data: tx.callData,
      });
    } catch (e) {
      // A revert means stale proofs or roots, or notes already spent. Anything
      // else is the RPC, and the caller should retry, not rebuild proofs.
      const why = classifySimulationError(e);
      if (why === "revert")
        throw new RelayRefused("simulation reverted", { cause: e });
      if (why === "funds")
        throw new RelayRefused("relayer is out of gas funds, try again later", {
          cause: e,
        });
      throw new RelayRefused("network unavailable, try again", { cause: e });
    }

    // Backstop for the budget, which counts calls: a migration withdraw costs
    // a few hundred thousand gas, so a batch estimated far above that per call
    // is doing something else and is not paid for.
    if (gas > BigInt(calls) * MAX_GAS_PER_CALL) {
      throw new RelayRefused("batch needs more gas than a migration should");
    }

    // If earlier sends are still unmined (a fee spike outran them), new ones
    // would queue behind their nonces and look sent while going nowhere.
    // Refuse until the backlog clears instead of growing it.
    const [latestNonce, pendingNonce] = await Promise.all([
      client.getLatestNonce(this.address),
      client.getPendingNonce(this.address),
    ]);
    if (pendingNonce - latestNonce >= MAX_UNMINED) {
      logger.warn("STUCK_TXS", {
        chainId: chain.chainId,
        unmined: pendingNonce - latestNonce,
      });
      throw new RelayRefused("relayer is busy, try again later");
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
    // The estimate is baseFee * 1.2 + tip, which two full blocks in a row
    // outrun, leaving the tx (and every send queued behind its nonce) stuck.
    // Offer up to 2x the base fee, within the cap. Only what is used is paid.
    // Some RPCs suggest a tip far below what blocks actually pay (Alchemy on
    // Ethereum: ~180 wei vs ~0.025 gwei), slow enough to outlast the site's
    // status poll. minPriorityFeeGwei sets a floor.
    let maxPriorityFeePerGas = fees.maxPriorityFeePerGas;
    if (
      chain.minPriorityFeeWei !== undefined &&
      maxPriorityFeePerGas < chain.minPriorityFeeWei
    )
      maxPriorityFeePerGas = chain.minPriorityFeeWei;
    let maxFeePerGas = fees.baseFeePerGas * 2n + maxPriorityFeePerGas;
    if (maxFeePerGas < fees.maxFeePerGas) maxFeePerGas = fees.maxFeePerGas;
    if (
      chain.maxFeePerGasWei !== undefined &&
      maxFeePerGas > chain.maxFeePerGasWei
    )
      maxFeePerGas = chain.maxFeePerGasWei;
    // The tip can never exceed the max fee.
    if (maxPriorityFeePerGas > maxFeePerGas)
      maxPriorityFeePerGas = maxFeePerGas;

    // The nonce is read from the node for every send rather than counted
    // locally, so a send that failed leaves no gap. The tx is signed here, so
    // its hash is known before it is broadcast: whatever the broadcast says, we
    // can ask the chain whether this exact tx got through before calling it a
    // failure or sending anything else.
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) {
        // Another instance took the nonce. Re-check the batch is still valid
        // before paying for it again.
        await client.estimateGas({
          account: this.address,
          to: tx.to,
          data: tx.callData,
        });
      }
      // The pending count can lag right after a send behind a load-balanced
      // RPC, handing out the same nonce twice. Use the larger of it and the
      // last nonce we used + 1, but only shortly after that send: past that,
      // trust the node, so a dropped tx does not leave a gap behind it.
      let nonce = await client.getPendingNonce(this.address);
      const last = this.lastNonce.get(tx.chainId);
      if (last && now - last.at < NONCE_MEMORY_MS && last.nonce + 1 > nonce) {
        // Only build on our last nonce if that tx is really out there. If the
        // node never got it (a broadcast with no answer), following it would
        // leave a gap that every later send queues behind and never mines.
        if (await seen(client, last.hash)) nonce = last.nonce + 1;
        else this.lastNonce.delete(tx.chainId);
      }
      const signed = await client.signTransaction({
        to: tx.to,
        data: tx.callData,
        gas: (gas * (100n + GAS_BUFFER_PCT)) / 100n,
        nonce,
        maxFeePerGas,
        maxPriorityFeePerGas,
      });
      const hash = keccak256(signed);
      // Remembered before broadcasting, so a client retrying after a timeout
      // finds this hash even if the broadcast's own answer was lost.
      this.recent.set(key, { hash, at: now });
      try {
        await client.sendRawTransaction(signed);
      } catch (e) {
        // "already known", "nonce too low" after our own tx landed, or a
        // timeout after the node took it: the send worked.
        if (await landed(client, hash)) {
          this.lastNonce.set(tx.chainId, { nonce, at: now, hash });
          window.push({ at: now, calls });
          this.afterSend(chain, client);
          return hash;
        }
        // The node already holds this exact signed tx: it was sent.
        if (/already known/i.test(e instanceof Error ? e.message : String(e))) {
          this.lastNonce.set(tx.chainId, { nonce, at: now, hash });
          window.push({ at: now, calls });
          this.afterSend(chain, client);
          return hash;
        }
        if (isNonceConflict(e)) {
          this.recent.delete(key);
          if (attempt === 0) continue;
          throw e;
        }
        // No answer from the RPC: the node may have taken the tx and just not
        // shown it yet (a load-balanced RPC can ask a different backend).
        // Keep the hash, so a retry checks it again before sending anything.
        if (isTransportError(e)) {
          // Treat it as possibly sent: the next send must not reuse its nonce,
          // and its gas counts against the budget.
          this.lastNonce.set(tx.chainId, { nonce, at: now, hash });
          window.push({ at: now, calls });
          throw new RelayRefused("network unavailable, try again", {
            cause: e,
          });
        }
        this.recent.delete(key);
        // The node answered and refused the tx itself. A batch too big for a
        // block never succeeds on retry, so say so instead of "try again".
        if (GAS_LIMIT_TEXT.test(e instanceof Error ? e.message : String(e))) {
          throw new RelayRefused(
            "batch is too large for one transaction, migrate fewer notes at once",
            { cause: e },
          );
        }
        if (classifySimulationError(e) === "funds") {
          logger.warn("OUT_OF_FUNDS", {
            chainId: chain.chainId,
            address: this.address,
          });
          throw new RelayRefused(
            "relayer is out of gas funds, try again later",
            { cause: e },
          );
        }
        throw e;
      }
      // Only sends that reached the chain count against the budget, so a
      // flaky RPC cannot lock out valid migrations.
      this.lastNonce.set(tx.chainId, { nonce, at: now, hash });
      window.push({ at: now, calls });
      this.afterSend(chain, client);
      return hash;
    }
  }

  private afterSend(chain: ChainConfig, client: ChainClient) {
    if (chain.minBalanceWei === undefined) return;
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

  /**
   * Status by hash. The hash does not say which chain it is on, so every
   * configured chain is asked; chains are few and these are cheap reads.
   */
  async status(hash: Hash): Promise<StatusResult> {
    let seen = false;
    let failures = 0;
    for (const client of this.clients.values()) {
      try {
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
      } catch (e) {
        failures += 1;
        logger.warn("status lookup failed", { detail: redact(e) });
      }
    }
    if (seen) return { status: "MINING", error: null, txHash: hash };
    // Not found anywhere we could ask. If some RPC did not answer, the tx may
    // be there, so say we do not know rather than "PENDING".
    if (failures > 0) throw new StatusUnavailable("status lookup failed");
    return { status: "PENDING", error: null, txHash: null };
  }
}

/** True when the chain knows this tx (pending or mined). RPC errors count as "not seen". */
const landed = async (client: ChainClient, hash: Hash): Promise<boolean> => {
  try {
    if ((await client.getReceiptStatus(hash)) !== null) return true;
    return await client.isKnownTransaction(hash);
  } catch {
    return false;
  }
};

/**
 * A remembered hash is only worth handing back if it is still pending or it
 * succeeded. A reverted one is a failed migration, so the batch is sent again
 * (and re-simulated first, which refuses it if the proofs are now stale).
 */
const reusable = async (client: ChainClient, hash: Hash): Promise<boolean> => {
  // RPC errors propagate: "could not ask" is not "dropped", and treating it
  // as dropped would resend a batch that may be mining.
  const receipt = await client.getReceiptStatus(hash);
  if (receipt === "success") return true;
  if (receipt === "reverted") return false;
  return client.isKnownTransaction(hash);
};

/**
 * The caller-facing reason for an error that was not already turned into a
 * RelayRefused (the re-simulation after a nonce collision, nonce and fee
 * reads). Same three answers as the first simulation, so the site can tell
 * "rebuild proofs" from "retry".
 */
const reasonFor = (e: unknown): string => {
  switch (classifySimulationError(e)) {
    case "revert":
      return "simulation reverted";
    case "funds":
      return "relayer is out of gas funds, try again later";
    default:
      return "network unavailable, try again";
  }
};

const GAS_LIMIT_TEXT =
  /exceeds block gas limit|intrinsic gas too low|gas limit reached|gas required exceeds/i;

/** No answer at all (HTTP error, timeout, rate limit), as opposed to the node refusing the tx. */
const isTransportError = (e: unknown): boolean => {
  if (e instanceof BaseError) {
    return !!e.walk(
      (x) =>
        x instanceof HttpRequestError ||
        x instanceof TimeoutError ||
        x instanceof LimitExceededRpcError ||
        (x as { status?: number }).status === 429,
    );
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /HTTP request failed|took too long|timed? ?out|ECONN|fetch failed|socket hang up/i.test(
    msg,
  );
};

/** Pending or mined, as far as this RPC can tell. An RPC error counts as not seen. */
const seen = async (client: ChainClient, hash: Hash): Promise<boolean> => {
  try {
    if ((await client.getReceiptStatus(hash)) !== null) return true;
    return await client.isKnownTransaction(hash);
  } catch {
    return false;
  }
};
