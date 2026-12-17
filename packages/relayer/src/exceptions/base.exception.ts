/**
 * Unified error codes for the Relayer.
 */
export enum ErrorCode {
  // Base errors
  UNKNOWN = "UNKNOWN",
  INVALID_INPUT = "INVALID_INPUT",
  UNAUTHORIZED = "UNAUTHORIZED",
  RATE_LIMITED = "RATE_LIMITED",
  ORIGIN_NOT_ALLOWED = "ORIGIN_NOT_ALLOWED",
  NOT_FOUND = "NOT_FOUND",

  // Withdrawal data assertions
  INVALID_DATA = "INVALID_DATA",
  INVALID_ABI = "INVALID_ABI",
  PROCESSOOOR_MISMATCH = "PROCESSOOOR_MISMATCH",
  FEE_RECEIVER_MISMATCH = "FEE_RECEIVER_MISMATCH",
  FEE_MISMATCH = "FEE_MISMATCH",
  FEE_TOO_LOW = "FEE_TOO_LOW",
  FEE_TOO_HIGH = "FEE_TOO_HIGH",
  CONTEXT_MISMATCH = "CONTEXT_MISMATCH",
  RELAYER_COMMITMENT_REJECTED = "RELAYER_COMMITMENT_REJECTED",
  REQUEST_IN_FLIGHT = "REQUEST_IN_FLIGHT",
  RELAY_REVERT_LIMIT = "RELAY_REVERT_LIMIT",
  RELAY_GAS_TOO_HIGH = "RELAY_GAS_TOO_HIGH",
  INSUFFICIENT_WITHDRAWN_VALUE = "INSUFFICIENT_WITHDRAWN_VALUE",
  MISMATCHING_WITHDRAWN_VALUE = "MISMATCHING_WITHDRAWN_VALUE",
  ASSET_NOT_SUPPORTED = "ASSET_NOT_SUPPORTED",

  // Config errors
  INVALID_CONFIG = "INVALID_CONFIG",
  FEE_BPS_OUT_OF_BOUNDS = "FEE_BPS_OUT_OF_BOUNDS",
  CHAIN_NOT_SUPPORTED = "CHAIN_NOT_SUPPORTED",
  MAX_GAS_PRICE = "MAX_GAS_PRICE",

  // Proof errors
  INVALID_PROOF = "INVALID_PROOF",

  // Contract errors
  CONTRACT_ERROR = "CONTRACT_ERROR",
  TRANSACTION_ERROR = "TRANSACTION_ERROR",
  TRANSACTION_REVERTED = "TRANSACTION_REVERTED",
  TRANSACTION_NOT_INCLUDED = "TRANSACTION_NOT_INCLUDED",
  RELAY_FEE_NOT_RECEIVED = "RELAY_FEE_NOT_RECEIVED",
  RELAYER_OUT_OF_FUNDS = "RELAYER_OUT_OF_FUNDS",
  RELAYER_BUSY = "RELAYER_BUSY",
  RPC_UNAVAILABLE = "RPC_UNAVAILABLE",
  TRANSACTION_PENDING = "TRANSACTION_PENDING",

  // SDK error. Wrapper for sdk's native errors
  SDK_ERROR = "SDK_ERROR",

  // Quote errors
  QUOTE_ERROR = "QUOTE_ERROR",
  UNSUPPORTED_FEATURE = "UNSUPPORTED_FEATURE",
  AMOUNT_LOW = "AMOUNT_LOW",
}

/**
 * Base error class for the Relayer.
 * All other error classes should extend this.
 */
export class RelayerError extends Error {
  constructor(
    message: string,
    public readonly code: ErrorCode = ErrorCode.UNKNOWN,
    public readonly details?: Record<string, unknown> | string,
  ) {
    super(message);
    this.name = this.constructor.name;

    // Maintains proper stack trace
    Error.captureStackTrace(this, this.constructor);
  }

  /**
   * Creates a JSON representation of the error.
   */
  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      details: this.details,
    };
  }

  public toPrettyString(): string {
    let details: string;
    if (typeof this.details === "object") {
      details = JSON.stringify(this.details);
    } else if (typeof this.details === "string") {
      details = this.details;
    } else {
      details = "";
    }
    return `${this.name}::${this.code}(${this.message}, ${details})`
  }

  public static unknown(message?: string): RelayerError {
    return new RelayerError(message || "", ErrorCode.UNKNOWN);
  }

  public static assetNotSupported(
    details?: Record<string, unknown> | string) {
    return new RelayerError("Asset is not supported", ErrorCode.ASSET_NOT_SUPPORTED, details);
  }

  /**
   * The relayer's base fee_bps for an asset is at or above the pool's on-chain
   * maxRelayFeeBPS, so no withdrawal amount can be relayed. This is a relayer
   * misconfiguration (or a cap lowered on-chain), not a client error.
   */
  public static feeBpsOutOfBounds(
    details?: Record<string, unknown> | string) {
    return new RelayerError(
      "Relayer base fee is at or above the pool's maximum relay fee; this relayer cannot relay this asset",
      ErrorCode.FEE_BPS_OUT_OF_BOUNDS,
      details,
    );
  }

}

export class ValidationError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.INVALID_INPUT,
    details?: Record<string, unknown>,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  /**
   * Creates an error for input validation failures.
   */
  public static invalidInput(
    details?: Record<string, unknown>,
  ): ValidationError {
    return new ValidationError(
      "Failed to parse request payload",
      ErrorCode.INVALID_INPUT,
      details,
    );
  }

  public static invalidQuerystring(
    details?: Record<string, unknown>,
  ): ValidationError {
    return new ValidationError(
      "Failed to parse request parameters",
      ErrorCode.INVALID_INPUT,
      details,
    );
  }

}

export class RateLimitError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.RATE_LIMITED,
    details?: Record<string, unknown>,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static tooManyRequests(scope: string, retryAfterSec: number): RateLimitError {
    return new RateLimitError("Too many requests, slow down", ErrorCode.RATE_LIMITED, {
      scope,
      retryAfterSec,
    });
  }
}

export class AuthError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.UNAUTHORIZED,
    details?: Record<string, unknown>,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static unauthorized(): AuthError {
    return new AuthError("Missing or invalid api key", ErrorCode.UNAUTHORIZED);
  }
}

export class ForbiddenError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.ORIGIN_NOT_ALLOWED,
    details?: Record<string, unknown>,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static originNotAllowed(): ForbiddenError {
    return new ForbiddenError("Origin not allowed", ErrorCode.ORIGIN_NOT_ALLOWED);
  }
}

export class ZkError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.INVALID_PROOF,
    details?: Record<string, unknown>,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  /**
   * Creates an error for input validation failures.
   */
  public static invalidProof(details?: Record<string, unknown>): ZkError {
    return new ZkError("Invalid proof", ErrorCode.INVALID_PROOF, details);
  }
}

export class ConfigError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.INVALID_CONFIG,
    details?: Record<string, unknown> | string,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  /**
   * Creates an error for input validation failures.
   */
  public static default(
    details?: Record<string, unknown> | string,
  ): ConfigError {
    return new ConfigError("Invalid config", ErrorCode.INVALID_CONFIG, details);
  }

  /**
   * Creates an error for gas price spikes
   */
  public static maxGasPrice(
    details?: Record<string, unknown> | string,
  ): ConfigError {
    return new ConfigError("Gas price too high", ErrorCode.MAX_GAS_PRICE, details)
  }
}

export class WithdrawalValidationError extends RelayerError {
  constructor(
    message: string,
    code: ErrorCode = ErrorCode.INVALID_DATA,
    details?: Record<string, unknown> | string,
  ) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static invalidWithdrawalAbi(
    details?: Record<string, unknown>,
  ): WithdrawalValidationError {
    return new WithdrawalValidationError(
      "Failed to parse withdrawal data",
      ErrorCode.INVALID_ABI,
      details,
    );
  }

  public static processooorMismatch(
    details?: string,
  ): WithdrawalValidationError {
    return new WithdrawalValidationError(
      "Processooor must be the Entrypoint when relaying",
      ErrorCode.PROCESSOOOR_MISMATCH,
      details,
    );
  }

  public static feeReceiverMismatch(
    details: string,
  ): WithdrawalValidationError {
    return new WithdrawalValidationError(
      "Fee receiver does not match relayer",
      ErrorCode.FEE_RECEIVER_MISMATCH,
      details,
    );
  }

  public static feeTooLow(details: string) {
    return new WithdrawalValidationError(
      "Fee is lower than required by relayer",
      ErrorCode.FEE_TOO_LOW,
      details,
    );
  }

  public static feeTooHigh(details: string) {
    return new WithdrawalValidationError(
      "Fee is higher than the maximum allowed by the pool",
      ErrorCode.FEE_TOO_HIGH,
      details,
    );
  }

  public static revertLimitReached(details: string) {
    return new WithdrawalValidationError(
      "Relays for this note reverted too often; try again later",
      ErrorCode.RELAY_REVERT_LIMIT,
      details,
    );
  }

  public static relayGasTooHigh(details: string) {
    return new WithdrawalValidationError(
      "Relay transaction needs more gas than the relayer allows",
      ErrorCode.RELAY_GAS_TOO_HIGH,
      details,
    );
  }

  public static requestInFlight(details: string) {
    return new WithdrawalValidationError(
      "A relay for this note is already being processed",
      ErrorCode.REQUEST_IN_FLIGHT,
      details,
    );
  }

  public static feeMismatch(details: string) {
    return new WithdrawalValidationError(
      "Fee does not match relayer fee",
      ErrorCode.FEE_MISMATCH,
      details,
    );
  }

  public static relayerCommitmentRejected(details: string) {
    return new WithdrawalValidationError(
      "Relayer commitment is too old or invalid",
      ErrorCode.RELAYER_COMMITMENT_REJECTED,
      details,
    );
  }

  public static contextMismatch(details: string) {
    return new WithdrawalValidationError(
      "Context does not match public signal",
      ErrorCode.CONTEXT_MISMATCH,
      details,
    );
  }

  public static withdrawnValueTooSmall(details: string) {
    return new WithdrawalValidationError(
      "Withdrawn value is too small",
      ErrorCode.INSUFFICIENT_WITHDRAWN_VALUE,
      details,
    );
  }

  public static withdrawnValueMismatch(details: string) {
    return new WithdrawalValidationError(
      "Withdrawn value is too small",
      ErrorCode.INSUFFICIENT_WITHDRAWN_VALUE,
      details,
    );
  }

  public static override assetNotSupported(details: string) {
    return new WithdrawalValidationError(
      "Asset not supported on this chain",
      ErrorCode.ASSET_NOT_SUPPORTED,
      details,
    );
  }
}

export class SdkError extends RelayerError {
  constructor(message: string, details?: Record<string, unknown> | string, code: ErrorCode = ErrorCode.SDK_ERROR) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static scopeDataError(error: Error) {
    return new SdkError(`SdkError: SCOPE_DATA_ERROR ${error.message}`);
  }

  public static assetConfigError(error: Error) {
    return new SdkError(`SdkError: ASSET_CONFIG_ERROR ${error.message}`);
  }

  /** The asset has no pool on the Entrypoint (all-zero `assetConfig`). */
  public static assetNotRegistered(details: string) {
    return new SdkError("SdkError: ASSET_NOT_REGISTERED", details, ErrorCode.ASSET_NOT_SUPPORTED);
  }
}

export class BlockchainError extends RelayerError {
  constructor(message: string, code: ErrorCode = ErrorCode.CONTRACT_ERROR, details?: Record<string, unknown> | string) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static txError(
    details?: Record<string, unknown> | string) {
    return new BlockchainError("Transaction failed", ErrorCode.TRANSACTION_ERROR, details);
  }

  /** The transaction was mined but reverted on-chain. */
  public static txReverted(
    details?: Record<string, unknown> | string) {
    return new BlockchainError("Transaction reverted", ErrorCode.TRANSACTION_REVERTED, details);
  }

  /**
   * A privately sent transaction was dropped instead of mined: the private
   * RPC never includes a transaction that would revert.
   */
  public static txNotIncluded(
    details?: Record<string, unknown> | string) {
    return new BlockchainError("Transaction was not included", ErrorCode.TRANSACTION_NOT_INCLUDED, details);
  }

  /** The relayer wallet can't pay for gas on this chain. Retry later or use another relayer. */
  public static relayerOutOfFunds(
    details?: Record<string, unknown> | string) {
    return new BlockchainError(
      "Relayer is temporarily out of funds on this chain",
      ErrorCode.RELAYER_OUT_OF_FUNDS,
      details,
    );
  }

  /** Another relayer transaction took the nonce (concurrent sends). Safe to retry. */
  public static relayerBusy(
    details?: Record<string, unknown> | string) {
    return new BlockchainError("Relayer is busy, retry in a few seconds", ErrorCode.RELAYER_BUSY, details);
  }

  /** The chain RPC failed or timed out before anything was sent. Safe to retry. */
  public static rpcUnavailable(
    details?: Record<string, unknown> | string) {
    return new BlockchainError("Chain RPC is unavailable, retry later", ErrorCode.RPC_UNAVAILABLE, details);
  }

  /**
   * The transaction was sent but its receipt did not arrive in time. It may
   * still be mined: check the hash before retrying.
   */
  public static txPending(
    details?: Record<string, unknown> | string) {
    return new BlockchainError(
      "Transaction was sent but not confirmed in time",
      ErrorCode.TRANSACTION_PENDING,
      details,
    );
  }

  /** The relay receipt does not show the relay fee reaching the fee recipient. */
  public static relayFeeNotReceived(
    details?: Record<string, unknown> | string) {
    return new BlockchainError("Relay fee was not received", ErrorCode.RELAY_FEE_NOT_RECEIVED, details);
  }

}

export class QuoterError extends RelayerError {
  constructor(message: string, code: ErrorCode = ErrorCode.QUOTE_ERROR, details?: Record<string, unknown> | string) {
    super(message, code, details);
    this.name = this.constructor.name;
  }

  public static override assetNotSupported(
    details?: Record<string, unknown> | string) {
    return new QuoterError("Asset is not supported by quoter", ErrorCode.ASSET_NOT_SUPPORTED, details);
  }

  public static cowQuoterError(
    details?: Record<string, unknown> | string) {
    return new QuoterError("CowSwap quote error", ErrorCode.QUOTE_ERROR, details);
  }

  public static chainNotSupported(
    details?: Record<string, unknown> | string) {
    return new QuoterError("Chain is not supported by quoter", ErrorCode.CHAIN_NOT_SUPPORTED, details);
  }

  public static amountTooLow(
  details?: Record<string, unknown> | string) {
    return new QuoterError("Amount to quote is too low", ErrorCode.AMOUNT_LOW, details);
  }

  public static extraGasNotSupported(
  details?: Record<string, unknown> | string) {
    return new QuoterError("Extra gas is not supported", ErrorCode.UNSUPPORTED_FEATURE, details);
  }

  public static poolConfigUnavailable(
  details?: Record<string, unknown> | string) {
    return new QuoterError("Could not read the pool's on-chain configuration", ErrorCode.QUOTE_ERROR, details);
  }

  public static feeExceedsPoolMax(
  details?: Record<string, unknown> | string) {
    return new QuoterError("Quoted fee exceeds the pool's maximum relay fee; withdrawal amount is too small to cover relay costs", ErrorCode.FEE_TOO_HIGH, details);
  }
}
