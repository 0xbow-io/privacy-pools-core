import { Hex, keccak256, LocalAccount, toHex } from "viem";

/**
 * Private, revert-protected transaction submission (Flashbots Protect style).
 *
 * A relay sent to the public mempool that reverts still costs the relayer its
 * gas. Sent to a revert-protected RPC it is never included when it would
 * revert, so it costs nothing; the RPC keeps retrying for `blockRange` blocks
 * and then drops it.
 *
 * Docs: https://docs.flashbots.net/flashbots-protect/settings-guide
 */

/** Ethereum mainnet slot time; the private route is a mainnet feature. */
export const BLOCK_TIME_MS = 12_000;

/**
 * Upper bound for `blockRange`. The relay request waits for inclusion (or the
 * drop) within one HTTP request, which Cloud Run cuts at 300 s, and the
 * extra-gas swap still has to fit after it.
 */
export const PRIVATE_TX_MAX_BLOCK_RANGE = 12;

/** Blocks waited past `blockRange` before a transaction is declared dropped. */
const DROP_MARGIN_BLOCKS = 3;

const NONCE_REQUEST_TIMEOUT_MS = 5_000;

/** The `blockRange` query parameter of a private RPC URL, if set. */
export function privateTxBlockRange(url: string): number | undefined {
  const raw = new URL(url).searchParams.get("blockRange");
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

/**
 * Why a private RPC URL is unusable, or undefined when it is fine. The URL must
 * bound how long the RPC retries, so the relayer knows when to stop waiting.
 */
export function privateTxUrlProblem(url: string): string | undefined {
  const blockRange = privateTxBlockRange(url);
  if (blockRange === undefined) {
    return "must set a blockRange query parameter (e.g. ?blockRange=10)";
  }
  if (blockRange < 1 || blockRange > PRIVATE_TX_MAX_BLOCK_RANGE) {
    return `blockRange must be between 1 and ${PRIVATE_TX_MAX_BLOCK_RANGE}`;
  }
  return undefined;
}

/** How long to wait for a privately sent transaction before treating it as dropped. */
export function privateTxWaitMs(url: string): number {
  const blockRange = privateTxBlockRange(url) ?? PRIVATE_TX_MAX_BLOCK_RANGE;
  return (blockRange + DROP_MARGIN_BLOCKS) * BLOCK_TIME_MS;
}

/**
 * The `X-Flashbots-Signature` header for a JSON-RPC body: the EIP-191 signature
 * of keccak256(body) as a hex string, as in the Flashbots code examples.
 */
export async function flashbotsSignature(account: LocalAccount, body: string): Promise<string> {
  const signature = await account.signMessage({ message: keccak256(toHex(body)) });
  return `${account.address}:${signature}`;
}

/**
 * The account's pending nonce as the private RPC sees it. Pending private
 * transactions are invisible to public nodes, and the private RPC only counts
 * them when the request is signed by the account.
 */
export async function privatePendingNonce(
  url: string,
  account: LocalAccount,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getTransactionCount",
    params: [account.address, "pending"],
  });
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Flashbots-Signature": await flashbotsSignature(account, body),
    },
    body,
    signal: AbortSignal.timeout(NONCE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`private RPC nonce request failed with HTTP ${response.status}`);
  }
  const json = await response.json() as { result?: Hex; error?: { message?: string; }; };
  if (typeof json.result !== "string") {
    throw new Error(`private RPC nonce request failed: ${json.error?.message ?? "no result"}`);
  }
  return Number(BigInt(json.result));
}
