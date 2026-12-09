import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeFunctionData,
  parseAbiParameters,
  sliceHex,
  type Hex,
} from "viem";
import type { ChainConfig } from "./config.js";

export class InvalidCalldata extends Error {
  override name = "InvalidCalldata";
}

/** Multicall3.aggregate3((address,bool,bytes)[]) */
export const AGGREGATE3_SELECTOR = "0x82ad56cb";
/** v1 PrivacyPool.withdraw((address,bytes),(uint256[2],uint256[2][2],uint256[2],uint256[8])) */
export const WITHDRAW_SELECTOR = "0x30c0766d";
/**
 * Byte offset of the withdrawn value in withdraw() calldata. The head is the
 * selector, the dynamic _withdrawal offset (1 word), then the static proof:
 * pA (2), pB (4), pC (2), pubSignals (8). ProofLib.withdrawnValue is
 * pubSignals[2], so the word index is 1 + 2 + 4 + 2 + 2 = 11.
 */
export const WITHDRAW_AMOUNT_OFFSET = 4 + 11 * 32;

/**
 * A migration batch may only do one thing: zero-amount withdrawals on known v1
 * pools, bundled through Multicall3 with every call required to succeed. Any
 * other calldata would let a caller spend the relayer's gas on arbitrary work.
 */
export const validateMigrationBatch = (
  tx: { to: string; callData: Hex },
  chain: ChainConfig,
  maxCalls: number,
): number => {
  if (tx.to.toLowerCase() !== chain.multicallAddress.toLowerCase()) {
    throw new InvalidCalldata("batch must target the migration multicall");
  }
  if (!tx.callData.toLowerCase().startsWith(AGGREGATE3_SELECTOR)) {
    throw new InvalidCalldata("batch must call aggregate3");
  }

  let calls: readonly {
    target: string;
    allowFailure: boolean;
    callData: Hex;
  }[];
  try {
    [calls] = decodeAbiParameters(
      parseAbiParameters(
        "(address target, bool allowFailure, bytes callData)[]",
      ),
      sliceHex(tx.callData, 4),
    );
  } catch {
    throw new InvalidCalldata("could not decode aggregate3 calldata");
  }

  // Same padding rule for the outer call: decoding ignores trailing bytes,
  // and they would still cost calldata gas.
  const outer = encodeFunctionData({
    abi: AGGREGATE3_ABI,
    functionName: "aggregate3",
    args: [calls.map((c) => ({ ...c, target: c.target as `0x${string}` }))],
  });
  if (outer.toLowerCase() !== tx.callData.toLowerCase())
    throw new InvalidCalldata("aggregate3 calldata is not canonical");

  if (calls.length === 0) throw new InvalidCalldata("batch has no calls");
  if (calls.length > maxCalls)
    throw new InvalidCalldata(`batch has more than ${maxCalls} calls`);

  const allowed = new Set(chain.allowedPools.map((p) => p.toLowerCase()));
  for (const call of calls) {
    if (call.allowFailure)
      throw new InvalidCalldata("every call must have allowFailure=false");
    if (!allowed.has(call.target.toLowerCase()))
      throw new InvalidCalldata("call targets a pool that is not allowlisted");
    if (!call.callData.toLowerCase().startsWith(WITHDRAW_SELECTOR)) {
      throw new InvalidCalldata("call is not withdraw()");
    }
    const needed = 2 + (WITHDRAW_AMOUNT_OFFSET + 32) * 2;
    if (call.callData.length < needed)
      throw new InvalidCalldata("withdraw() calldata is truncated");
    const amount = BigInt(
      sliceHex(
        call.callData,
        WITHDRAW_AMOUNT_OFFSET,
        WITHDRAW_AMOUNT_OFFSET + 32,
      ),
    );
    if (amount !== 0n)
      throw new InvalidCalldata("withdraw() amount must be zero");

    // Exactly the call the v1 site builds, byte for byte: processooor is the
    // migration multicall, data is empty, and the bytes are the canonical
    // encoding. Otherwise a caller could pad a call (trailing bytes, or a
    // large `data` bound into their own proof) and spend far more gas per
    // call than the hourly budget assumes.
    let decoded: ReturnType<typeof decodeFunctionData<typeof WITHDRAW_ABI>>;
    try {
      decoded = decodeFunctionData({ abi: WITHDRAW_ABI, data: call.callData });
    } catch {
      throw new InvalidCalldata("could not decode withdraw() calldata");
    }
    const [withdrawal] = decoded.args;
    if (
      withdrawal.processooor.toLowerCase() !==
      chain.multicallAddress.toLowerCase()
    )
      throw new InvalidCalldata("withdraw() processooor must be the multicall");
    if (withdrawal.data !== "0x")
      throw new InvalidCalldata("withdraw() data must be empty");
    const canonical = encodeFunctionData({
      abi: WITHDRAW_ABI,
      functionName: "withdraw",
      args: decoded.args,
    });
    if (canonical.toLowerCase() !== call.callData.toLowerCase())
      throw new InvalidCalldata("withdraw() calldata is not canonical");
  }
  return calls.length;
};

const WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    outputs: [],
    inputs: [
      {
        name: "_withdrawal",
        type: "tuple",
        components: [
          { name: "processooor", type: "address" },
          { name: "data", type: "bytes" },
        ],
      },
      {
        name: "_proof",
        type: "tuple",
        components: [
          { name: "pA", type: "uint256[2]" },
          { name: "pB", type: "uint256[2][2]" },
          { name: "pC", type: "uint256[2]" },
          { name: "pubSignals", type: "uint256[8]" },
        ],
      },
    ],
  },
] as const;

const AGGREGATE3_ABI = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
    outputs: [],
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
  },
] as const;
