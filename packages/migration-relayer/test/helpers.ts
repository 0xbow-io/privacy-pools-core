import {
  concat,
  encodeFunctionData,
  getAddress,
  keccak256,
  numberToHex,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import type { ChainConfig, RelayerConfig } from "../src/config.js";
import type { ChainClient } from "../src/relayer.js";
import { MIGRATION_MULTICALL_ADDRESS } from "../src/config.js";

export const POOL: Address = getAddress(
  "0x1111111111111111111111111111111111111111",
);
export const OTHER: Address = getAddress(
  "0x2222222222222222222222222222222222222222",
);
// anvil's first dev key, never funded anywhere real
export const TEST_KEY: Hex =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const withdrawAbi = [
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

const aggregate3Abi = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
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
    outputs: [],
  },
] as const;

/** Real withdraw() calldata, encoded from the contract's ABI. pubSignals[2] is the withdrawn value. */
export const withdrawCall = (value = 0n, salt = 101n): Hex =>
  encodeFunctionData({
    abi: withdrawAbi,
    functionName: "withdraw",
    args: [
      { processooor: MIGRATION_MULTICALL_ADDRESS, data: "0x" },
      {
        pA: [1n, 2n],
        pB: [
          [3n, 4n],
          [5n, 6n],
        ],
        pC: [7n, 8n],
        pubSignals: [salt, 102n, value, 104n, 105n, 106n, 107n, 108n],
      },
    ],
  });

export const batch = (
  calls: { target: Address; allowFailure?: boolean; callData: Hex }[],
): Hex =>
  encodeFunctionData({
    abi: aggregate3Abi,
    functionName: "aggregate3",
    args: [
      calls.map((c) => ({
        target: c.target,
        allowFailure: c.allowFailure ?? false,
        callData: c.callData,
      })),
    ],
  });

export const chain = (overrides: Partial<ChainConfig> = {}): ChainConfig => ({
  chainId: 10,
  rpcUrl: "https://rpc.invalid/key-abc",
  multicallAddress: MIGRATION_MULTICALL_ADDRESS,
  allowedPools: [POOL],
  maxCallsPerHour: 30,
  ...overrides,
});

export const config = (
  overrides: Partial<RelayerConfig> = {},
  chainOverrides: Partial<ChainConfig> = {},
): RelayerConfig => ({
  privateKey: TEST_KEY,
  chains: new Map([[10, chain(chainOverrides)]]),
  maxCallsPerBatch: 20,
  maxBatchesPerRequest: 10,
  ...overrides,
});

type TxArgs = { to: Address; data: Hex; gas: bigint; nonce: number };

/**
 * An in-memory chain: signing is deterministic, a broadcast advances the
 * nonce and makes the hash known, exactly like a node's mempool.
 */
export const fakeClient = (overrides: Partial<ChainClient> = {}) => {
  const sent: TxArgs[] = [];
  const signedArgs = new Map<Hex, TxArgs>();
  const known = new Set<Hash>();
  const state = { nonce: 0, unmined: 0 };
  const client: ChainClient = {
    estimateGas: async () => 100_000n,
    estimateFeesPerGas: async () => ({
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      baseFeePerGas: 1_500_000_000n,
    }),
    getPendingNonce: async () => state.nonce,
    /** Everything broadcast is mined at once unless a test says otherwise. */
    getLatestNonce: async () => state.nonce - state.unmined,
    signTransaction: async (args) => {
      const signed = concat([
        numberToHex(args.nonce, { size: 32 }),
        numberToHex(args.gas, { size: 32 }),
        args.data,
      ]);
      signedArgs.set(signed, args);
      return signed;
    },
    sendRawTransaction: async (signed) => {
      const hash = keccak256(signed);
      if (known.has(hash)) throw new Error("already known");
      sent.push(signedArgs.get(signed) as TxArgs);
      known.add(hash);
      state.nonce += 1;
      return hash;
    },
    getBalance: async () => 10n ** 18n,
    getReceiptStatus: async () => null,
    isKnownTransaction: async (hash) => known.has(hash),
    ...overrides,
  };
  /** The default broadcast, for tests that wrap it. */
  const broadcast = client.sendRawTransaction;
  return { client, sent, state, known, broadcast };
};
