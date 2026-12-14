/**
 * Handles withdrawal requests within the Privacy Pool relayer.
 */
import { Address, erc20Abi, getAddress, Hex, parseEventLogs, TransactionReceipt } from "viem";
import { RelayerConfig } from "../config/index.js";
import {
  BlockchainError,
  ConfigError,
  ErrorCode,
  RelayerError,
  WithdrawalValidationError,
  ZkError,
} from "../exceptions/base.exception.js";
import {
  RelayerResponse,
  WithdrawalPayload,
} from "../interfaces/relayer/request.js";
import { db, sdkProvider, UniswapProvider, web3Provider } from "../providers/index.js";
import { RelayerDatabase } from "../types/db.types.js";
import { SdkProviderInterface } from "../types/sdk.types.js";
import { decodeWithdrawalData, isNative, parseSignals } from "../utils.js";
import { quoteService } from "./quote.service.js";
import { Web3Provider } from "../providers/web3.provider.js";
import { FeeCommitment } from "../interfaces/relayer/common.js";
import { uniswapProvider } from "../providers/index.js";
import { WRAPPED_NATIVE_TOKEN_ADDRESS } from "../providers/uniswap/constants.js";
import { Withdrawal, WithdrawalProof } from "@0xbow/privacy-pools-core-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { ChainId } from "../types.js";
import { redactUrls, safeChainErrorMessage } from "../redact.js";
import { createModuleLogger } from "../logger/index.js";
import { classifyBroadcastError } from "../providers/broadcastErrors.js";
import { decodeStealthWithdrawalData, stealthDataProblem } from "../stealth.js";

/**
 * Nullifiers of requests currently being processed, keyed `${chainId}:${nullifierHash}`.
 *
 * Two requests spending the same note can both pass simulation before either is
 * mined; the second then reverts on-chain. Holding a lock for the whole request
 * stops the duplicate before it is broadcast. Process-local: a relayer running as
 * several instances needs a shared lock instead.
 */
const inFlightNullifiers = new Set<string>();

/**
 * A relay that passes simulation but reverts on-chain leaves the note unspent,
 * so it could be resubmitted forever at the relayer's expense (e.g. a native
 * recipient contract that reverts only on-chain). After this many reverts in
 * the window, the note is refused until the window passes.
 */
export const MAX_RELAY_REVERTS = 2;
export const RELAY_REVERT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Class representing the Privacy Pool Relayer, responsible for processing withdrawal requests.
 */
export class PrivacyPoolRelayer {
  /** Database instance for storing and updating request states. */
  protected db: RelayerDatabase;
  /** SDK provider for handling contract interactions. */
  protected sdkProvider: SdkProviderInterface;
  /** Web3 provider for handling blockchain interactions. */
  protected web3Provider: Web3Provider;
  protected uniswapProvider: UniswapProvider;

  /**
   * Initializes a new instance of the Privacy Pool Relayer.
   */
  constructor() {
    this.db = db;
    this.sdkProvider = sdkProvider;
    this.web3Provider = web3Provider;
    this.uniswapProvider = uniswapProvider;
  }

  /**
   * Handles a withdrawal request.
   *
   * @param {WithdrawalPayload} req - The withdrawal request payload.
   * @param {number} chainId - The chain ID to process the request on.
   * @returns {Promise<RelayerResponse>} - A promise resolving to the relayer response.
   */
  async handleRequest(req: WithdrawalPayload, chainId: ChainId): Promise<RelayerResponse> {
    const requestId = crypto.randomUUID();
    const timestamp = Date.now();
    let inFlightKey: string | undefined;
    // Requests are stored only once their proof verifies: storing every
    // unauthenticated body let anyone grow the database without limit.
    let stored = false;

    try {
      inFlightKey = acquireInFlight(req, chainId);
      await this.assertBelowRevertLimit(req, chainId, timestamp);
      await this.validateWithdrawal(req, chainId);

      const extraGas = req.feeCommitment?.extraGas ?? false;

      const isValidWithdrawalProof = await this.verifyProof(req.proof);
      if (!isValidWithdrawalProof) {
        throw ZkError.invalidProof();
      }

      await this.db.createNewRequest(requestId, timestamp, req);
      stored = true;

      // We do early check, before relaying
      if (extraGas) {
        if (!WRAPPED_NATIVE_TOKEN_ADDRESS[chainId])
          throw RelayerError.unknown(`Missing wrapped native token for chain ${chainId}`);
      }

      let response: { hash: string; receipt: TransactionReceipt; };
      try {
        response = await this.broadcastWithdrawal(req, chainId);
      } catch (error) {
        // A private-route drop is a revert that cost no gas; it still counts
        // toward the note's limit so the same note can't be retried forever.
        if (error instanceof BlockchainError && (
          error.code === ErrorCode.TRANSACTION_REVERTED ||
          error.code === ErrorCode.TRANSACTION_NOT_INCLUDED
        )) {
          await this.recordRelayRevert(req, chainId);
        }
        throw error;
      }

      // From here the withdrawal is final on-chain. Nothing below may turn it
      // into a failure response: the client would think its note is unspent
      // and retry, and the stored request would lose the relay hash.
      try {
        await this.db.updateBroadcastedRequest(requestId, response.hash);
      } catch (dbError) {
        logger.error("Failed to record relayed request", { requestId, txHash: response.hash, error: dbError });
      }

      // Stealth withdrawals relayed without the periphery get their ERC-5564 announcement here.
      // Same rule as the swap below: a failed announcement must not turn a final withdrawal into a failure.
      let txAnnounce: string | undefined;
      try {
        txAnnounce = await this.announceIfStealth(req, chainId, response);
      } catch (error) {
        logger.error("Stealth announcement failed after a successful relay", {
          requestId,
          error: safeChainErrorMessage(error),
        });
      }

      let txSwap: string | undefined;
      let swapError: string | undefined;
      if (extraGas) {
        try {
          txSwap = await this.swapForNativeAndFund(req.scope, req.withdrawal, req.proof, chainId, response.receipt);
        } catch (error) {
          swapError = error instanceof RelayerError
            ? redactUrls(error.toPrettyString())
            : safeChainErrorMessage(error);
          logger.error("Extra-gas swap failed after a successful relay", {
            requestId,
            error_code: error instanceof RelayerError ? error.code : ErrorCode.UNKNOWN,
          });
        }
      }

      return {
        success: true,
        txHash: response.hash,
        txSwap,
        txAnnounce,
        swapError,
        timestamp,
        requestId,
      };
    } catch (error) {
      // This message is returned to the client and stored: it must never carry
      // raw viem error text, which embeds the RPC URL and its API key.
      const errorMessage = error instanceof RelayerError
        ? redactUrls(error.toPrettyString())
        : safeChainErrorMessage(error);

      if (stored) {
        await this.db.updateFailedRequest(requestId, errorMessage);
      } else {
        // Code only: messages and details can carry request data (nullifier, amounts).
        logger.info("Relay request rejected before storage", {
          error_code: error instanceof RelayerError ? error.code : ErrorCode.UNKNOWN,
        });
      }
      return {
        success: false,
        error: errorMessage,
        timestamp,
        requestId,
      };
    } finally {
      if (inFlightKey !== undefined) {
        inFlightNullifiers.delete(inFlightKey);
      }
    }
  }

  private async assertBelowRevertLimit(req: WithdrawalPayload, chainId: ChainId, now: number) {
    const { existingNullifierHash } = parseSignals(req.proof.publicSignals);
    const reverts = await this.db.countRelayReverts(
      chainId,
      existingNullifierHash.toString(),
      now - RELAY_REVERT_WINDOW_MS,
    );
    if (reverts >= MAX_RELAY_REVERTS) {
      throw WithdrawalValidationError.revertLimitReached(
        `Nullifier ${existingNullifierHash.toString(16)} on chain ${chainId}: ${reverts} reverted relays in the last 24h`,
      );
    }
  }

  private async recordRelayRevert(req: WithdrawalPayload, chainId: ChainId) {
    try {
      const { existingNullifierHash } = parseSignals(req.proof.publicSignals);
      await this.db.recordRelayRevert(chainId, existingNullifierHash.toString(), Date.now());
    } catch (error) {
      // Never let bookkeeping hide the revert itself.
      logger.error("Failed to record relay revert", { chain_id: chainId, error });
    }
  }

  async swapForNativeAndFund(scope: bigint, withdrawal: Withdrawal, proof: WithdrawalProof, chainId: ChainId, relayReceipt: TransactionReceipt) {

    const { assetAddress } = await this.sdkProvider.scopeData(scope, chainId);
    if (isNative(assetAddress)) {
      // we shouldn't be here
      return;
    }

    // The swap pays out of the relayer's own token balance, so it must only run
    // for a relay that succeeded. broadcastWithdrawal already rejects reverted
    // receipts; check again here so no other caller can skip it.
    if (relayReceipt.status !== "success") {
      throw BlockchainError.txReverted({ hash: relayReceipt.transactionHash, step: "swapForNativeAndFund" });
    }
    const { gasUsed: relayGasUsed, effectiveGasPrice: relayGasPrice } = relayReceipt;


    const chain = new RelayerConfig().chain(chainId);
    const [ assetConfig, error ] = await chain.assetConfig(assetAddress);
    if (error) {
      throw ConfigError.default(error);
    } 
    const feeReceiver = await chain.feeReceiverAddress();
    const entrypointAddress = await chain.entrypointAddress();
    const { recipient, feeRecipient, relayFeeBPS } = decodeWithdrawalData(withdrawal.data);
    const withdrawnValue = parseSignals(proof.publicSignals).withdrawnValue;
    const gasPrice = await web3Provider.getGasPrice(chainId);

    // Same formula as Entrypoint._deductFee: fee = withdrawn * relayFeeBPS / 10_000.
    const feeGross = withdrawnValue * relayFeeBPS / 10_000n;
    const feeBase = withdrawnValue * assetConfig!.fee_bps / 10_000n;

    // Only swap fee tokens the relay actually delivered.
    const feeReceived = relayFeeReceived(relayReceipt, assetAddress, entrypointAddress, feeRecipient);
    if (feeReceived < feeGross) {
      throw BlockchainError.relayFeeNotReceived({
        hash: relayReceipt.transactionHash,
        expected: feeGross.toString(),
        received: feeReceived.toString(),
      });
    }

    const relayerGasRefundValue = gasPrice * quoteService.extraGasTxCost + relayGasPrice * relayGasUsed;

    const txHash = await this.uniswapProvider.swapExactInputForWeth({
    // const txHash = await cowProvider.swapExactInputForWeth({ //TODO swaps are arbitrum for now 
      chainId,
      feeGross,
      feeBase,
      refundAmount: relayerGasRefundValue,
      tokenIn: assetAddress,
      nativeRecipient: recipient,
      feeReceiver
    });

    return txHash;
  }

  /**
   * Verifies a withdrawal proof.
   *
   * @param {WithdrawalPayload["proof"]} proof - The proof to be verified.
   * @returns {Promise<boolean>} - A promise resolving to a boolean indicating verification success.
   */
  protected async verifyProof(
    proof: WithdrawalPayload["proof"],
  ): Promise<boolean> {
    return this.sdkProvider.verifyWithdrawal(proof);
  }

  /**
   * Broadcasts a withdrawal transaction.
   *
   * @param {WithdrawalPayload} withdrawal - The withdrawal payload.
   * @param {number} chainId - The chain ID to broadcast on.
   * @returns {Promise<{ hash: string }>} - A promise resolving to the transaction hash.
   */
  protected async broadcastWithdrawal(
    withdrawal: WithdrawalPayload,
    chainId: number,
  ): Promise<{ hash: string; receipt: TransactionReceipt; announced?: boolean; }> {
    let result: { hash: string; receipt: TransactionReceipt; announced?: boolean; };
    try {
      const stealthRelayer = decodeStealthWithdrawalData(withdrawal.withdrawal.data as Hex)
        ? await new RelayerConfig().chain(chainId as ChainId).stealthRelayerAddress()
        : undefined;
      if (stealthRelayer) {
        const relayed = await this.web3Provider.relayAndAnnounce(
          chainId as ChainId, stealthRelayer as Hex, withdrawal.withdrawal, withdrawal.proof, withdrawal.scope,
        );
        result = { ...relayed, announced: true };
      } else {
        result = await this.sdkProvider.broadcastWithdrawal(withdrawal, chainId);
      }
    } catch (error) {
      const classified = classifyBroadcastError(error);
      if (classified) {
        if (!(error instanceof RelayerError)) {
          logger.warn("Relay broadcast failed", {
            chainId,
            code: classified.code,
            error_name: (error as Error)?.name,
            error: safeChainErrorMessage(error),
          });
        }
        throw classified;
      }
      // A relayer bug, not a chain condition: never swallow it silently.
      logger.error("Unexpected error while broadcasting relay", {
        chainId,
        error_name: (error as Error)?.name,
        error: safeChainErrorMessage(error),
      });
      throw RelayerError.unknown("Something went wrong while broadcasting Tx");
    }
    // viem resolves waitForTransactionReceipt for reverted transactions too, so a
    // relay that passed simulation but reverted on-chain must be caught here.
    if (result.receipt.status !== "success") {
      throw BlockchainError.txReverted({ hash: result.hash });
    }
    return result;
  }

  /**
   * Stealth withdrawals without the periphery: once the relay tx is mined, announce through the ERC-5564
   * Announcer from the relayer signer. Not atomic: if this second tx fails, the funds are already at the
   * stealth address and the announcement can be re-sent by anyone from the public calldata.
   */
  protected async announceIfStealth(
    req: WithdrawalPayload,
    chainId: ChainId,
    relay: { hash: string; announced?: boolean },
  ): Promise<string | undefined> {
    const stealth = decodeStealthWithdrawalData(req.withdrawal.data as Hex);
    if (!stealth || relay.announced) return undefined;
    const announcer = await new RelayerConfig().chain(chainId).announcerAddress();
    const { hash } = await this.web3Provider.announce(chainId, announcer as Hex, stealth.recipient, stealth.announcement);
    return hash;
  }

  /**
   * Validates a withdrawal request against relayer rules.
   *
   * @param {WithdrawalPayload} wp - The withdrawal payload.
   * @param {number} chainId - The chain ID to validate against.
   * @throws {WithdrawalValidationError} - If validation fails.
   * @throws {ValidationError} - If public signals are malformed.
   */
  protected async validateWithdrawal(wp: WithdrawalPayload, chainId: ChainId) {
    const chain = new RelayerConfig().chain(chainId);
    const [
      entrypointAddress, 
      feeReceiverAddress, 
      signerPrivateKey, 
    ] = await Promise.all([

      chain.entrypointAddress(),
      chain.feeReceiverAddress(),
      chain.signerPrivateKey(),
    ]);

    const signerAddress = privateKeyToAccount(signerPrivateKey).address;
    
    const extraGas = wp.feeCommitment?.extraGas ?? false;

    // If there's a fee commitment, then we use it's withdrawalData as source of truth to check against the proof.
    const withdrawalData = wp.feeCommitment ? wp.feeCommitment.withdrawalData : wp.withdrawal.data;
    if ((wp.feeCommitment !== undefined) && (wp.feeCommitment.withdrawalData !== wp.withdrawal.data)) {
      throw WithdrawalValidationError.relayerCommitmentRejected(
        `Signed commitment does not match withdrawal data, exiting early: commitment data ${wp.feeCommitment.withdrawalData}, request data ${wp.withdrawal.data}`,
      );
    }

    const { feeRecipient, relayFeeBPS } = decodeWithdrawalData(withdrawalData);
    const proofSignals = parseSignals(wp.proof.publicSignals);

    if ((wp.feeCommitment !== undefined) && (wp.feeCommitment.amount !== proofSignals.withdrawnValue)) {
      throw WithdrawalValidationError.withdrawnValueTooSmall(
        `WithdrawnValue mismatch: expected "${wp.feeCommitment.amount}", got "${proofSignals.withdrawnValue}".`,
      );
    }

    if (wp.withdrawal.processooor !== entrypointAddress) {
      throw WithdrawalValidationError.processooorMismatch(
        `Processooor mismatch: expected "${entrypointAddress}", got "${wp.withdrawal.processooor}".`,
      );
    }

    if (extraGas && !await chain.isFeeReceiverSameAsSigner()) {
      if (getAddress(feeRecipient) !== getAddress(signerAddress)) {
        throw WithdrawalValidationError.feeReceiverMismatch(
          `Fee recipient with extraGas mismatch: expected "${signerAddress}", got "${feeRecipient}".`,
        );
      }
    } else {
      if (getAddress(feeRecipient) !== feeReceiverAddress) {
        throw WithdrawalValidationError.feeReceiverMismatch(
          `Fee recipient mismatch: expected "${feeReceiverAddress}", got "${feeRecipient}".`,
        );
      }
    }

    const withdrawalContext = BigInt(
      this.sdkProvider.calculateContext({ processooor: wp.withdrawal.processooor, data: withdrawalData }, wp.scope),
    );
    if (proofSignals.context !== withdrawalContext) {
      throw WithdrawalValidationError.contextMismatch(
        `Context mismatch: expected "${withdrawalContext.toString(16)}", got "${proofSignals.context.toString(16)}".`,
      );
    }

    const { assetAddress } = await this.sdkProvider.scopeData(wp.scope, chainId);

    let stealth;
    try {
      stealth = decodeStealthWithdrawalData(withdrawalData);
    } catch {
      throw WithdrawalValidationError.invalidWithdrawalAbi({ name: "StealthData", message: "stealth announcement does not decode" });
    }
    if (stealth) {
      const problem = stealthDataProblem(stealth, { asset: assetAddress, withdrawnValue: proofSignals.withdrawnValue });
      if (problem) {
        throw WithdrawalValidationError.invalidWithdrawalAbi({ name: "StealthData", message: problem });
      }
    }

    // Get asset configuration for this chain and asset
    const [assetConfig, error]  = await chain.assetConfig(assetAddress);

    if (error) {
      throw WithdrawalValidationError.assetNotSupported(error);
    }

    // The Entrypoint reverts with RelayFeeGreaterThanMax past this bound; reject
    // here instead of burning gas on a relay tx that cannot succeed.
    let maxRelayFeeBPS: bigint;
    try {
      ({ maxRelayFeeBPS } = await this.sdkProvider.getAssetConfig(chainId, assetAddress));
    } catch (e) {
      if (e instanceof RelayerError && e.code === ErrorCode.ASSET_NOT_SUPPORTED) {
        throw WithdrawalValidationError.assetNotSupported(e.details as string);
      }
      throw e;
    }
    if (relayFeeBPS > maxRelayFeeBPS) {
      throw WithdrawalValidationError.feeTooHigh(
        `Relay fee ${relayFeeBPS} BPS exceeds pool maximum ${maxRelayFeeBPS} BPS for asset ${assetAddress}`,
      );
    }

    if (wp.feeCommitment) {

      if (wp.feeCommitment.asset != assetAddress) {
        throw WithdrawalValidationError.relayerCommitmentRejected(
          `Asset in commitment does not match withdrawal scope asset: expected ${wp.feeCommitment.asset}, received ${assetAddress}`,
        );
      }

      // TODO: remove this check beacuse we should already have errored out at the begining
      const { relayFeeBPS: commitmentRelayFeeBPS } = decodeWithdrawalData(wp.feeCommitment.withdrawalData);
      if (relayFeeBPS !== commitmentRelayFeeBPS) {
        throw WithdrawalValidationError.relayerCommitmentRejected(
          `Proof relay fee does not match signed commitment: pi:=${relayFeeBPS}, commitment:=${commitmentRelayFeeBPS}`,
        );
      }

      if (commitmentExpired(wp.feeCommitment)) {
        throw WithdrawalValidationError.relayerCommitmentRejected(
          `Relay fee commitment expired, please quote again`,
        );
      }

      if (!await validFeeCommitment(chainId, wp.feeCommitment)) {
        throw WithdrawalValidationError.relayerCommitmentRejected(
          `Invalid relayer commitment`,
        );
      }

    } else {

      const currentFeeBPS = await quoteService.quoteFeeBPSNative({
        chainId,
        amountIn: proofSignals.withdrawnValue,
        assetAddress,
        baseFeeBPS: assetConfig!.fee_bps,
        extraGas
      });

      if (relayFeeBPS < currentFeeBPS.feeBPS) {
        throw WithdrawalValidationError.feeTooLow(
          `Relay fee too low: expected at least "${currentFeeBPS}", got "${relayFeeBPS}".`,
        );
      }

    }

    if (proofSignals.withdrawnValue < assetConfig!.min_withdraw_amount) {
      throw WithdrawalValidationError.withdrawnValueTooSmall(
        `Withdrawn value too small: expected minimum "${assetConfig!.min_withdraw_amount}", got "${proofSignals.withdrawnValue}".`,
      );
    }

  }

}

const logger = createModuleLogger(PrivacyPoolRelayer);

/**
 * Registers the request's nullifier as in flight; throws if it already is.
 * @returns The key to release when the request finishes.
 */
function acquireInFlight(req: WithdrawalPayload, chainId: ChainId): string {
  const { existingNullifierHash } = parseSignals(req.proof.publicSignals);
  const key = `${chainId}:${existingNullifierHash.toString()}`;
  if (inFlightNullifiers.has(key)) {
    throw WithdrawalValidationError.requestInFlight(
      `Nullifier ${existingNullifierHash.toString(16)} on chain ${chainId} is already being relayed`,
    );
  }
  inFlightNullifiers.add(key);
  return key;
}

/**
 * Sums the ERC-20 `asset` transfers from the Entrypoint to `feeRecipient` in a relay receipt.
 */
export function relayFeeReceived(
  receipt: TransactionReceipt,
  asset: Address,
  entrypoint: Address,
  feeRecipient: Address,
): bigint {
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs });
  return transfers
    .filter((log) =>
      getAddress(log.address) === getAddress(asset) &&
      getAddress(log.args.from) === getAddress(entrypoint) &&
      getAddress(log.args.to) === getAddress(feeRecipient))
    .reduce((total, log) => total + log.args.value, 0n);
}

function commitmentExpired(feeCommitment: FeeCommitment): boolean {
  return feeCommitment.expiration < Number(new Date());
}

async function validFeeCommitment(chainId: ChainId, feeCommitment: FeeCommitment): Promise<boolean> {
  return web3Provider.verifyRelayerCommitment(chainId, feeCommitment);
}
