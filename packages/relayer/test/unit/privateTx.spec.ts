import { createServer, IncomingHttpHeaders, Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { Address, decodeFunctionData, encodeFunctionData, Hex, keccak256, recoverMessageAddress, toHex, TransactionReceipt, WaitForTransactionReceiptTimeoutError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { abi as entrypointAbi } from "../../src/abis/entrypoint.abi.js";
import { RelayerConfig } from "../../src/config/index.js";
import { zVariableChainConfig } from "../../src/config/schemas.js";
import { BlockchainError, ErrorCode } from "../../src/exceptions/base.exception.js";
import {
  BLOCK_TIME_MS,
  flashbotsSignature,
  PRIVATE_TX_MAX_BLOCK_RANGE,
  privatePendingNonce,
  privateTxUrlProblem,
  privateTxWaitMs,
} from "../../src/providers/privateTx.js";
import { SdkProvider } from "../../src/providers/sdk.provider.js";
import { ChainId } from "../../src/types.js";

const CHAIN_ID = 31337 as ChainId;
const ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const TX_HASH = "0x00000000000000000000000000000000000000000000000000000000000000bb" as Hex;
const SIGNED_TX = "0x02f8aa" as Hex;

describe("private RPC URL rules", () => {
  it("requires a bounded blockRange", () => {
    expect(privateTxUrlProblem("https://rpc.flashbots.net/fast")).toMatch(/blockRange/);
    expect(privateTxUrlProblem("https://rpc.flashbots.net/fast?blockRange=0")).toMatch(/between/);
    expect(privateTxUrlProblem(`https://rpc.flashbots.net/fast?blockRange=${PRIVATE_TX_MAX_BLOCK_RANGE + 1}`)).toMatch(/between/);
    expect(privateTxUrlProblem("https://rpc.flashbots.net/fast?blockRange=10")).toBeUndefined();
  });

  it("is enforced by the chain config schema, and the field stays optional", () => {
    const base = { chain_id: 1, chain_name: "mainnet", rpc_url: "https://eth.example/v2/key" };
    expect(zVariableChainConfig.safeParse(base).success).toBe(true);
    expect(zVariableChainConfig.safeParse({ ...base, private_tx_rpc_url: "https://rpc.flashbots.net/fast" }).success).toBe(false);
    expect(zVariableChainConfig.safeParse({ ...base, private_tx_rpc_url: "https://rpc.flashbots.net/fast?blockRange=10" }).success).toBe(true);
  });

  it("waits past blockRange, and the longest wait fits Cloud Run's 300s request limit", () => {
    expect(privateTxWaitMs("https://rpc.flashbots.net/fast?blockRange=10")).toBeGreaterThan(10 * BLOCK_TIME_MS);
    expect(privateTxWaitMs(`https://rpc.flashbots.net/fast?blockRange=${PRIVATE_TX_MAX_BLOCK_RANGE}`)).toBeLessThanOrEqual(240_000);
  });
});

describe("Flashbots signature and signed nonce", () => {
  it("signs keccak256(body) as an EIP-191 message from the relayer account", async () => {
    const body = '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionCount","params":["0x1","pending"]}';
    const [address, signature] = (await flashbotsSignature(ACCOUNT, body)).split(":");
    expect(address).toBe(ACCOUNT.address);
    const signer = await recoverMessageAddress({ message: keccak256(toHex(body)), signature: signature as Hex });
    expect(signer).toBe(ACCOUNT.address);
  });

  it("asks for the pending nonce with a signature over the exact body sent", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x2a" })));
    const nonce = await privatePendingNonce("https://private.example?blockRange=10", ACCOUNT, fetchImpl as never);
    expect(nonce).toBe(42);

    const init = fetchImpl.mock.calls[0]![1];
    const body = init.body as string;
    expect(JSON.parse(body)).toMatchObject({ method: "eth_getTransactionCount", params: [ACCOUNT.address, "pending"] });
    const [, signature] = (init.headers as Record<string, string>)["X-Flashbots-Signature"]!.split(":");
    expect(await recoverMessageAddress({ message: keccak256(toHex(body)), signature: signature as Hex })).toBe(ACCOUNT.address);
  });

  it("throws on an HTTP or JSON-RPC error", async () => {
    const failing = vi.fn(async () => new Response("nope", { status: 503 }));
    await expect(privatePendingNonce("https://private.example", ACCOUNT, failing as never)).rejects.toThrow("HTTP 503");
    const rpcError = vi.fn(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "bad" } })));
    await expect(privatePendingNonce("https://private.example", ACCOUNT, rpcError as never)).rejects.toThrow("bad");
  });
});

/** A fake private RPC: answers the signed nonce query and accepts raw transactions. */
function fakePrivateRpc(opts: { nonce?: number; nonceStatus?: number; }) {
  const calls: { method: string; params: unknown[]; headers: IncomingHttpHeaders; }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(raw);
      calls.push({ method, params, headers: req.headers });
      if (method === "eth_getTransactionCount" && opts.nonceStatus) {
        res.writeHead(opts.nonceStatus).end("unavailable");
        return;
      }
      const result = method === "eth_getTransactionCount" ? toHex(opts.nonce ?? 0)
        : method === "eth_sendRawTransaction" ? TX_HASH
          : null;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  return {
    calls,
    async url(): Promise<string> {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/?blockRange=10`;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function receipt(): TransactionReceipt {
  return { status: "success", logs: [], transactionHash: TX_HASH } as unknown as TransactionReceipt;
}

function fakeSigner(publicNonce: number) {
  return {
    account: ACCOUNT,
    chain: { id: CHAIN_ID },
    estimateContractGas: vi.fn().mockResolvedValue(300_000n),
    simulateContract: vi.fn(async (args: Record<string, unknown>) => ({ request: { ...args } })),
    writeContract: vi.fn().mockResolvedValue(TX_HASH),
    getTransactionCount: vi.fn().mockResolvedValue(publicNonce),
    prepareTransactionRequest: vi.fn(async (args: Record<string, unknown>) => args),
    signTransaction: vi.fn().mockResolvedValue(SIGNED_TX),
    waitForTransactionReceipt: vi.fn().mockResolvedValue(receipt()),
    getTransactionReceipt: vi.fn().mockRejectedValue(new Error("not found")),
  };
}

const withdrawal = {
  withdrawal: { processooor: "0x0000000000000000000000000000000000000001" as Address, data: "0x" as Hex },
  proof: {
    proof: { pi_a: ["1", "2", "1"], pi_b: [["1", "2"], ["3", "4"], ["1", "0"]], pi_c: ["5", "6", "1"], protocol: "groth16", curve: "bn128" },
    publicSignals: ["0", "1", "1000", "0", "0", "0", "0", "0"],
  },
  scope: 1n,
} as never;

describe("SdkProvider.broadcastWithdrawal through the private route", () => {
  let rpc: ReturnType<typeof fakePrivateRpc>;

  function usePrivateUrl(url: string | undefined) {
    const chainProto = Object.getPrototypeOf(new RelayerConfig().chain(CHAIN_ID));
    vi.spyOn(chainProto, "private_tx_rpc_url").mockResolvedValue(url);
  }

  beforeEach(() => {
    rpc = fakePrivateRpc({ nonce: 7 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rpc.close();
  });

  it("signs locally and sends only to the private RPC, using the higher of both pending nonces", async () => {
    usePrivateUrl(await rpc.url());
    const signer = fakeSigner(5);
    const provider = new SdkProvider();
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);

    const result = await provider.broadcastWithdrawal(withdrawal, CHAIN_ID);

    expect(result.hash).toBe(TX_HASH);
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(signer.prepareTransactionRequest.mock.calls[0]![0]).toMatchObject({ nonce: 7, gas: 360_000n });
    // The privately sent call is the simulated one: relay(withdrawal, proof, scope) to the Entrypoint.
    const prepared = signer.prepareTransactionRequest.mock.calls[0]![0] as { to: Address; data: Hex; };
    const simulated = signer.simulateContract.mock.calls[0]![0] as { address: Address; args: unknown[]; };
    expect(prepared.to).toBe(simulated.address);
    expect(decodeFunctionData({ abi: entrypointAbi, data: prepared.data }).functionName).toBe("relay");
    expect(prepared.data).toBe(encodeFunctionData({ abi: entrypointAbi, functionName: "relay", args: simulated.args as never }));
    const sent = rpc.calls.find((c) => c.method === "eth_sendRawTransaction");
    expect(sent?.params).toEqual([SIGNED_TX]);
    const nonceCall = rpc.calls.find((c) => c.method === "eth_getTransactionCount");
    expect(nonceCall?.headers["x-flashbots-signature"]).toMatch(new RegExp(`^${ACCOUNT.address}:0x`));
  });

  it("keeps the public pending nonce when it is ahead", async () => {
    usePrivateUrl(await rpc.url());
    const signer = fakeSigner(9);
    const provider = new SdkProvider();
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);
    await provider.broadcastWithdrawal(withdrawal, CHAIN_ID);
    expect(signer.prepareTransactionRequest.mock.calls[0]![0]).toMatchObject({ nonce: 9 });
  });

  it("falls back to the public pending nonce when the signed lookup fails", async () => {
    await rpc.close();
    rpc = fakePrivateRpc({ nonceStatus: 503 });
    usePrivateUrl(await rpc.url());
    const signer = fakeSigner(5);
    const provider = new SdkProvider();
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);
    await provider.broadcastWithdrawal(withdrawal, CHAIN_ID);
    expect(signer.prepareTransactionRequest.mock.calls[0]![0]).toMatchObject({ nonce: 5 });
    expect(rpc.calls.some((c) => c.method === "eth_sendRawTransaction")).toBe(true);
  });

  it("reports a dropped relay as TRANSACTION_NOT_INCLUDED after waiting past blockRange", async () => {
    const url = await rpc.url();
    usePrivateUrl(url);
    const signer = fakeSigner(5);
    signer.waitForTransactionReceipt.mockRejectedValue(new WaitForTransactionReceiptTimeoutError({ hash: TX_HASH }));
    const provider = new SdkProvider();
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);

    const error = await provider.broadcastWithdrawal(withdrawal, CHAIN_ID).catch((e) => e);
    expect(error).toBeInstanceOf(BlockchainError);
    expect(error.code).toBe(ErrorCode.TRANSACTION_NOT_INCLUDED);
    expect(signer.waitForTransactionReceipt.mock.calls[0]![0].timeout).toBe(privateTxWaitMs(url));
  });

  it("returns a receipt that shows up right after the wait timed out", async () => {
    usePrivateUrl(await rpc.url());
    const signer = fakeSigner(5);
    signer.waitForTransactionReceipt.mockRejectedValue(new WaitForTransactionReceiptTimeoutError({ hash: TX_HASH }));
    signer.getTransactionReceipt.mockResolvedValue(receipt());
    const provider = new SdkProvider();
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);
    await expect(provider.broadcastWithdrawal(withdrawal, CHAIN_ID)).resolves.toMatchObject({ hash: TX_HASH });
  });

  it("keeps the public path when no private RPC is configured", async () => {
    usePrivateUrl(undefined);
    const signer = fakeSigner(5);
    const provider = new SdkProvider();
    vi.spyOn(provider, "getSigner").mockResolvedValue(signer as never);
    await provider.broadcastWithdrawal(withdrawal, CHAIN_ID);
    expect(signer.writeContract).toHaveBeenCalled();
    expect(signer.signTransaction).not.toHaveBeenCalled();
    expect(rpc.calls).toHaveLength(0);
  });
});
