import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import {
  Address,
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  Hex,
  http,
  parseAbi,
  parseTransaction,
  publicActions,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { abi as entrypointAbi } from "../../src/abis/entrypoint.abi.js";
import { RelayerConfig } from "../../src/config/index.js";
import { BlockchainError, ErrorCode, RelayerError } from "../../src/exceptions/base.exception.js";
import { classifyBroadcastError } from "../../src/providers/broadcastErrors.js";
import { SdkProvider } from "../../src/providers/sdk.provider.js";
import { PrivacyPoolRelayer } from "../../src/services/privacyPoolRelayer.service.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";
import { ChainId } from "../../src/types.js";

const CHAIN_ID = 31337 as ChainId;
const ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const TX_HASH = `0x${"ab".repeat(32)}` as Hex;
const PROCESSOOOR = "0x0000000000000000000000000000000000000001" as Address;

const withdrawal = {
  withdrawal: { processooor: PROCESSOOOR, data: "0x1234" as Hex },
  proof: {
    proof: { pi_a: ["11", "12", "1"], pi_b: [["21", "22"], ["23", "24"], ["1", "0"]], pi_c: ["31", "32", "1"], protocol: "groth16", curve: "bn128" },
    publicSignals: ["1", "2", "3", "4", "5", "6", "7", "8"],
  },
  scope: 99n,
} as never;

type Handler = (method: string, params: unknown[]) => unknown;

/**
 * A real viem wallet client over an in-process JSON-RPC transport: every call is
 * encoded, signed and decoded by viem itself, so ABI mistakes surface here.
 */
function realSigner(overrides: Partial<Record<string, Handler>> = {}) {
  const calls: { method: string; params: unknown[]; }[] = [];
  const defaults: Record<string, Handler> = {
    eth_chainId: () => "0x7a69",
    eth_estimateGas: () => "0x30d40",
    eth_call: () => "0x",
    eth_getTransactionCount: () => "0x5",
    eth_maxPriorityFeePerGas: () => "0x1",
    eth_gasPrice: () => "0x2",
    eth_blockNumber: () => "0x10",
    eth_getBlockByNumber: () => ({
      number: "0x10", hash: `0x${"11".repeat(32)}`, parentHash: `0x${"00".repeat(32)}`, timestamp: "0x1",
      baseFeePerGas: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [],
    }),
    eth_sendRawTransaction: () => TX_HASH,
    eth_getTransactionByHash: () => ({
      hash: TX_HASH, blockHash: `0x${"11".repeat(32)}`, blockNumber: "0x10", transactionIndex: "0x0",
      from: ACCOUNT.address, to: PROCESSOOOR, nonce: "0x5", gas: "0x1", value: "0x0", input: "0x", type: "0x2",
      maxFeePerGas: "0x2", maxPriorityFeePerGas: "0x1", chainId: "0x7a69", v: "0x0", r: "0x1", s: "0x1",
    }),
    eth_getTransactionReceipt: () => ({
      transactionHash: TX_HASH, blockHash: `0x${"11".repeat(32)}`, blockNumber: "0x10", transactionIndex: "0x0",
      from: ACCOUNT.address, to: PROCESSOOOR, status: "0x1", logs: [], cumulativeGasUsed: "0x1", gasUsed: "0x1",
      effectiveGasPrice: "0x1", type: "0x2", logsBloom: `0x${"00".repeat(256)}`, contractAddress: null,
    }),
  };
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown[]; }) {
      calls.push({ method, params: params ?? [] });
      const handler = overrides[method] ?? defaults[method];
      if (!handler) throw new Error(`unexpected RPC method ${method}`);
      return handler(method, params ?? []);
    },
  }, { retryCount: 0 });
  const client = createWalletClient({ account: ACCOUNT, chain: foundry, transport, pollingInterval: 5 }).extend(publicActions);
  return { client, calls };
}

function rpcError(code: number, message: string): Handler {
  return () => {
    throw Object.assign(new Error(message), { code });
  };
}

function providerWith(client: unknown): SdkProvider {
  const provider = new SdkProvider();
  vi.spyOn(provider, "getSigner").mockResolvedValue(client as never);
  const chainProto = Object.getPrototypeOf(new RelayerConfig().chain(CHAIN_ID));
  vi.spyOn(chainProto, "private_tx_rpc_url").mockResolvedValue(undefined);
  return provider;
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SdkProvider.broadcastWithdrawal with a real viem client", () => {
  it("encodes relay(withdrawal, proof, scope) for estimate, simulation and the signed transaction", async () => {
    const { client, calls } = realSigner();
    const entrypoint = await new RelayerConfig().chain(CHAIN_ID).entrypointAddress();

    const result = await providerWith(client).broadcastWithdrawal(withdrawal, CHAIN_ID);

    expect(result.hash).toBe(TX_HASH);
    expect(result.receipt.status).toBe("success");

    const estimate = calls.find((c) => c.method === "eth_estimateGas")!.params[0] as { data: Hex; to: Address; };
    const simulation = calls.find((c) => c.method === "eth_call")!.params[0] as { data: Hex; gas: Hex; };
    const raw = calls.find((c) => c.method === "eth_sendRawTransaction")!.params[0] as Hex;
    const sent = parseTransaction(raw);

    expect(estimate.to.toLowerCase()).toBe(entrypoint.toLowerCase());
    expect(sent.to?.toLowerCase()).toBe(entrypoint.toLowerCase());
    expect(simulation.data).toBe(estimate.data);
    expect(sent.data).toBe(estimate.data);
    // The simulation carries the same gas limit the transaction is sent with.
    expect(BigInt(simulation.gas)).toBe(sent.gas);

    const decoded = decodeFunctionData({ abi: entrypointAbi, data: sent.data! });
    expect(decoded.functionName).toBe("relay");
    const [w, proof, scope] = decoded.args as unknown as [
      { processooor: Address; data: Hex; },
      { pA: bigint[]; pB: bigint[][]; pC: bigint[]; pubSignals: bigint[]; },
      bigint,
    ];
    expect(w.processooor.toLowerCase()).toBe(PROCESSOOOR.toLowerCase());
    expect(w.data).toBe("0x1234");
    expect(proof.pA).toEqual([11n, 12n]);
    // Groth16 pB coordinates are swapped for the verifier.
    expect(proof.pB).toEqual([[22n, 21n], [24n, 23n]]);
    expect(proof.pC).toEqual([31n, 32n]);
    expect(proof.pubSignals).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]);
    expect(scope).toBe(99n);
  });

  it("reports a sent but unconfirmed relay as TRANSACTION_PENDING with its hash", async () => {
    const { client } = realSigner({ eth_getTransactionReceipt: () => null });
    const provider = providerWith(client);
    const original = client.waitForTransactionReceipt;
    vi.spyOn(client, "waitForTransactionReceipt").mockImplementation((args) => original({ ...args, timeout: 50 }));

    const error = await errorOf(provider.broadcastWithdrawal(withdrawal, CHAIN_ID));

    expect(error).toBeInstanceOf(BlockchainError);
    expect((error as BlockchainError).code).toBe(ErrorCode.TRANSACTION_PENDING);
    expect((error as BlockchainError).details).toMatchObject({ hash: TX_HASH });
  });
});

describe("classifyBroadcastError on real viem errors", () => {
  async function failure(overrides: Partial<Record<string, Handler>>) {
    const { client } = realSigner(overrides);
    return errorOf(providerWith(client).broadcastWithdrawal(withdrawal, CHAIN_ID));
  }

  it("tells the client the relayer is out of funds", async () => {
    const error = await failure({ eth_estimateGas: rpcError(-32000, "insufficient funds for gas * price + value: have 1 want 2") });
    expect(classifyBroadcastError(error)?.code).toBe(ErrorCode.RELAYER_OUT_OF_FUNDS);
  });

  it("reports nonce conflicts as RELAYER_BUSY", async () => {
    expect(classifyBroadcastError(await failure({ eth_sendRawTransaction: rpcError(-32000, "nonce too low: next nonce 6, tx nonce 5") }))?.code)
      .toBe(ErrorCode.RELAYER_BUSY);
    expect(classifyBroadcastError(await failure({ eth_sendRawTransaction: rpcError(-32000, "replacement transaction underpriced") }))?.code)
      .toBe(ErrorCode.RELAYER_BUSY);
  });

  it("keeps the revert name for contract reverts", async () => {
    const abi = parseAbi(["error NullifierAlreadySpent()"]);
    const data = encodeErrorResult({ abi, errorName: "NullifierAlreadySpent" });
    const error = await failure({
      eth_estimateGas: () => {
        throw Object.assign(new Error("execution reverted"), { code: 3, data });
      },
    });
    const classified = classifyBroadcastError(error);
    expect(classified?.code).toBe(ErrorCode.TRANSACTION_ERROR);
  });

  it("reports an unreachable RPC as RPC_UNAVAILABLE", async () => {
    const client = createWalletClient({
      account: ACCOUNT,
      chain: foundry,
      transport: http("http://127.0.0.1:1", { retryCount: 0, timeout: 2_000 }),
    }).extend(publicActions);
    const error = await errorOf(providerWith(client).broadcastWithdrawal(withdrawal, CHAIN_ID));
    expect(classifyBroadcastError(error)?.code).toBe(ErrorCode.RPC_UNAVAILABLE);
  });

  it("passes RelayerErrors through and leaves non-viem errors to the caller", () => {
    const own = BlockchainError.txReverted({ hash: TX_HASH });
    expect(classifyBroadcastError(own)).toBe(own);
    expect(classifyBroadcastError(new TypeError("x is undefined"))).toBeUndefined();
  });
});

class TestRelayer extends PrivacyPoolRelayer {
  constructor(sdk: Partial<SdkProviderInterface>) {
    super();
    this.sdkProvider = sdk as SdkProviderInterface;
  }
  broadcast(chainId: number) {
    return this.broadcastWithdrawal(withdrawal, chainId);
  }
}

describe("PrivacyPoolRelayer.broadcastWithdrawal error reporting", () => {
  it("returns the specific error for chain conditions", async () => {
    const { client } = realSigner({ eth_estimateGas: rpcError(-32000, "insufficient funds for gas * price + value") });
    const sdk = providerWith(client);
    const relayer = new TestRelayer({ broadcastWithdrawal: sdk.broadcastWithdrawal.bind(sdk) });

    const error = await errorOf(relayer.broadcast(CHAIN_ID));
    expect(error).toBeInstanceOf(RelayerError);
    expect((error as RelayerError).code).toBe(ErrorCode.RELAYER_OUT_OF_FUNDS);
    expect((error as RelayerError).message).toBe("Relayer is temporarily out of funds on this chain");
  });

  it("still answers UNKNOWN for relayer bugs, but logs what happened", async () => {
    const relayer = new TestRelayer({ broadcastWithdrawal: vi.fn().mockRejectedValue(new TypeError("cannot read x of undefined")) });
    const writes: string[] = [];
    const capture = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream; };
    for (const stream of [process.stdout, process.stderr, streams._stdout, streams._stderr]) {
      if (stream) vi.spyOn(stream, "write").mockImplementation(capture);
    }

    const error = await errorOf(relayer.broadcast(CHAIN_ID));

    expect((error as RelayerError).code).toBe(ErrorCode.UNKNOWN);
    const line = writes.find((w) => w.includes("Unexpected error while broadcasting relay"));
    expect(line).toBeDefined();
    expect(line).toContain("cannot read x of undefined");
    expect(line).toContain("TypeError");
  });
});
