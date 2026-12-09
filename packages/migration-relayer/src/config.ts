import { z } from "zod";
import {
  getAddress,
  isAddress,
  parseEther,
  parseGwei,
  type Address,
  type Hex,
} from "viem";

/** Multicall3 is deployed at the same address on every chain we support. */
export const MULTICALL3_ADDRESS: Address =
  "0xcA11bde05977b3631167028862bE2a173976CA11";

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
 *   CHAIN_CONFIGS        JSON: { "<chainId>": { rpcUrl, allowedPools, multicallAddress?, maxFeePerGasGwei?, minBalanceEth?, maxCallsPerHour? } }
 *   MAX_CALLS_PER_BATCH  optional, default 20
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
      multicallAddress: c.multicallAddress ?? MULTICALL3_ADDRESS,
      allowedPools: c.allowedPools,
      maxFeePerGasWei:
        c.maxFeePerGasGwei === undefined
          ? undefined
          : parseGwei(String(c.maxFeePerGasGwei)),
      minBalanceWei:
        c.minBalanceEth === undefined
          ? undefined
          : parseEther(String(c.minBalanceEth)),
      maxCallsPerHour: c.maxCallsPerHour ?? 100,
    });
  }

  return {
    privateKey: key.data as Hex,
    chains,
    maxCallsPerBatch: positiveInt(
      "MAX_CALLS_PER_BATCH",
      20,
      env.MAX_CALLS_PER_BATCH,
    ),
    maxBatchesPerRequest: positiveInt(
      "MAX_BATCHES_PER_REQUEST",
      10,
      env.MAX_BATCHES_PER_REQUEST,
    ),
  };
};
