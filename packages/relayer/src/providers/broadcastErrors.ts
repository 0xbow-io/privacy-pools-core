import { BlockchainError, RelayerError } from "../exceptions/base.exception.js";
import { safeChainErrorMessage } from "../redact.js";

type Walkable = { name?: string; message?: string; shortMessage?: string; walk?: (fn?: (e: unknown) => boolean) => unknown };

/** Finds the first error in a viem cause chain whose name is one of `names`. */
function findInChain(error: Walkable, names: readonly string[]): Walkable | undefined {
  if (typeof error.walk !== "function") return names.includes(error.name ?? "") ? error : undefined;
  const found = error.walk((e) => names.includes((e as Walkable | null)?.name ?? "")) as Walkable | null;
  return found && names.includes(found.name ?? "") ? found : undefined;
}

function chainText(error: Walkable): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let i = 0; current && i < 10; i++) {
    const e = current as Walkable & { details?: string; cause?: unknown };
    parts.push(e.shortMessage ?? "", e.details ?? "", e.message?.split("\n")[0] ?? "");
    current = e.cause;
  }
  return parts.join(" ").toLowerCase();
}

/** True for viem's own errors (every one of them carries `walk` and a `shortMessage`). */
function isViemBaseError(error: unknown): error is Walkable {
  return typeof error === "object" && error !== null
    && typeof (error as Walkable).walk === "function"
    && typeof (error as Walkable).shortMessage === "string";
}

/**
 * Turns an error thrown while estimating, simulating, sending or waiting for a
 * relay into a specific RelayerError, so the client learns whether to retry,
 * wait or go elsewhere. Returns undefined for errors that are not from viem
 * (relayer bugs), which the caller reports as UNKNOWN and logs.
 */
export function classifyBroadcastError(error: unknown): RelayerError | undefined {
  if (error instanceof RelayerError) return error;
  if (!isViemBaseError(error)) return undefined;

  const detail = safeChainErrorMessage(error);

  if (findInChain(error, ["ContractFunctionRevertedError"])) {
    return BlockchainError.txError(detail);
  }
  const text = chainText(error);
  if (findInChain(error, ["InsufficientFundsError"]) || text.includes("insufficient funds")) {
    return BlockchainError.relayerOutOfFunds();
  }
  if (
    findInChain(error, ["NonceTooLowError", "NonceTooHighError"])
    || text.includes("replacement transaction underpriced")
    || text.includes("already known")
  ) {
    return BlockchainError.relayerBusy();
  }
  if (findInChain(error, ["WaitForTransactionReceiptTimeoutError", "TransactionReceiptNotFoundError"])) {
    return BlockchainError.txPending(detail);
  }
  if (findInChain(error, ["HttpRequestError", "TimeoutError", "RpcRequestError", "SocketClosedError", "WebSocketRequestError"])) {
    return BlockchainError.rpcUnavailable();
  }
  return BlockchainError.txError(detail);
}
