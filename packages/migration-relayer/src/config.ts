import { z } from "zod";
import {
  getAddress,
  isAddress,
  parseEther,
  parseGwei,
  type Address,
  type Hex,
} from "viem";

/**
 * The Multicall3 copy the v1 site sends every migration batch to
 * (MULTICALL3_WITH_FALLBACK in privacy-pools-website
 * src/migration/utils/constants.ts). It has a payable fallback because a
 * zero-value withdraw still sends ETH to the processooor, which here is the
 * multicall itself, and the canonical Multicall3 would revert. Same address on
 * Ethereum, OP, Arbitrum and BSC.
 */
export const MIGRATION_MULTICALL_ADDRESS: Address =
  "0x35C06897600d29587515C526e523984e176Bf747";

export interface ChainConfig {
  chainId: number;
  /** JSON-RPC endpoint used to simulate, send and look up transactions. */
  rpcUrl: string;
  /** Multicall3 deployment the batch must target. */
  multicallAddress: Address;
  /** v1 Privacy Pool contracts a migration call may target. */
  allowedPools: Address[];
  /** Refuse to send while the network's maxFeePerGas is above this (wei). */
  maxFeePerGasWei?: bigint;
  /** Log a LOW_BALANCE warning once the sender holds less than this (wei). */
  minBalanceWei?: bigint;
  /** Floor for the priority fee (wei). Some RPCs suggest a tip far below what blocks pay. */
  minPriorityFeeWei?: bigint;
  /** Most withdraw() calls relayed per rolling hour on this chain, per instance. Bounds gas a caller can burn looping zero-value withdrawals. */
  maxCallsPerHour: number;
}

export interface RelayerConfig {
  privateKey: Hex;
  chains: ReadonlyMap<number, ChainConfig>;
  /** Most inner withdraw() calls accepted in one batch. */
  maxCallsPerBatch: number;
  /** Most batches accepted in one POST /migrate. */
  maxBatchesPerRequest: number;
}

const addressSchema = z
  .string()
  .refine((v) => isAddress(v), "not an address")
  .transform((v) => getAddress(v));

const chainSchema = z.object({
  rpcUrl: z.string().url(),
  multicallAddress: addressSchema.optional(),
  allowedPools: z.array(addressSchema).min(1),
  maxFeePerGasGwei: z.number().positive().optional(),
  minBalanceEth: z.number().positive().optional(),
  minPriorityFeeGwei: z.number().positive().optional(),
  maxCallsPerHour: z.number().int().positive().optional(),
});

const chainsSchema = z.record(z.string().regex(/^\d+$/), chainSchema);

const privateKeySchema = z
  .string()
  .regex(
    /^0x[0-9a-fA-F]{64}$/,
    "RELAYER_PRIVATE_KEY must be a 0x-prefixed 32 byte hex string",
  );

const positiveInt = (
  name: string,
  fallback: number,
  raw: string | undefined,
): number => {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`${name} must be a positive integer`);
  return n;
};

/**
 * Reads the relayer configuration from environment variables. Every platform
 * (Lambda, Cloud Run, Cloud Functions, Vercel) injects secrets as env vars from
 * its own secret store, so this is the one place configuration enters.
 *
 *   RELAYER_PRIVATE_KEY  sender EOA key, funded with native gas on every chain
 *   CHAIN_CONFIGS        JSON: { "<chainId>": { rpcUrl, allowedPools, multicallAddress?, maxFeePerGasGwei?, minPriorityFeeGwei?, minBalanceEth?, maxCallsPerHour? } }
 *   MAX_CALLS_PER_BATCH  optional, default 100. The site puts every note a user
 *                        has on a chain (all of its pools) in one batch.
 *   MAX_BATCHES_PER_REQUEST optional, default 10
 */
export const loadConfig = (
  env: Record<string, string | undefined> = process.env,
): RelayerConfig => {
  const key = privateKeySchema.safeParse(env.RELAYER_PRIVATE_KEY);
  if (!key.success)
    throw new Error("RELAYER_PRIVATE_KEY is missing or malformed");

  if (!env.CHAIN_CONFIGS) throw new Error("CHAIN_CONFIGS is missing");
  let rawChains: unknown;
  try {
    rawChains = JSON.parse(env.CHAIN_CONFIGS);
  } catch {
    throw new Error("CHAIN_CONFIGS is not valid JSON");
  }
  const parsed = chainsSchema.safeParse(rawChains);
  if (!parsed.success) {
    throw new Error(
      `CHAIN_CONFIGS is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
    );
  }
  if (Object.keys(parsed.data).length === 0)
    throw new Error("CHAIN_CONFIGS has no chains");

  const chains = new Map<number, ChainConfig>();
  for (const [id, c] of Object.entries(parsed.data)) {
    const chainId = Number(id);
    chains.set(chainId, {
      chainId,
      rpcUrl: c.rpcUrl,
      multicallAddress: c.multicallAddress ?? MIGRATION_MULTICALL_ADDRESS,
      allowedPools: c.allowedPools,
      maxFeePerGasWei:
        c.maxFeePerGasGwei === undefined
          ? undefined
          : parseGwei(decimal(c.maxFeePerGasGwei)),
      minBalanceWei:
        c.minBalanceEth === undefined
          ? undefined
          : parseEther(decimal(c.minBalanceEth)),
      minPriorityFeeWei:
        c.minPriorityFeeGwei === undefined
          ? undefined
          : parseGwei(decimal(c.minPriorityFeeGwei)),
      maxCallsPerHour: c.maxCallsPerHour ?? 300,
    });
  }

  return {
    privateKey: key.data as Hex,
    chains,
    maxCallsPerBatch: positiveInt(
      "MAX_CALLS_PER_BATCH",
      100,
      env.MAX_CALLS_PER_BATCH,
    ),
    maxBatchesPerRequest: positiveInt(
      "MAX_BATCHES_PER_REQUEST",
      10,
      env.MAX_BATCHES_PER_REQUEST,
    ),
  };
};

/**
 * A config number as a plain decimal string for parseUnits. String(1e-7) is
 * "1e-7", which viem rejects, and a tiny L2 tip floor is a realistic value.
 */
const decimal = (n: number): string =>
  n.toLocaleString("fullwide", {
    useGrouping: false,
    maximumFractionDigits: 20,
  });
