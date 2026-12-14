import http from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import {
  Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createPublicClient,
  encodeErrorResult,
  Hex,
  http as httpTransport,
  parseAbi,
} from "viem";
import { mainnet } from "viem/chains";
import { RelayerConfig } from "../../src/config/index.js";
import { BlockchainError } from "../../src/exceptions/base.exception.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { createModuleLogger } from "../../src/logger/index.js";
import { SdkProvider } from "../../src/providers/sdk.provider.js";
import { uniswapProvider } from "../../src/providers/uniswap/uniswap.provider.js";
import { web3Provider } from "../../src/providers/web3.provider.js";
import { redactUrls, safeChainErrorMessage } from "../../src/redact.js";
import { PrivacyPoolRelayer } from "../../src/services/privacyPoolRelayer.service.js";
import { ChainId } from "../../src/types.js";
import { SdkProviderInterface } from "../../src/types/sdk.types.js";
import { encodeWithdrawalData } from "../../src/utils.js";

const SECRET = "SECRET_RPC_API_KEY";
const CHAIN_ID = 31337 as ChainId;
const abi = parseAbi(["function relay(uint256)", "error NullifierAlreadySpent()"]);

let server: http.Server;
let rpcUrl: string;

/**
 * A real viem error from a JSON-RPC error response (e.g. a provider rate limit).
 * Its metaMessages start with "URL: <rpc url>", which carries the API key.
 */
async function transportError(): Promise<unknown> {
  const client = createPublicClient({ chain: mainnet, transport: httpTransport(rpcUrl, { retryCount: 0 }) });
  try {
    await client.simulateContract({
      address: "0x0000000000000000000000000000000000000001",
      abi,
      functionName: "relay",
      args: [1n],
      account: "0x0000000000000000000000000000000000000002",
    });
  } catch (e) {
    return e;
  }
  throw new Error("expected the fake RPC to fail");
}

function revertError(): ContractFunctionExecutionError {
  const data = encodeErrorResult({ abi, errorName: "NullifierAlreadySpent" });
  const cause = new ContractFunctionRevertedError({ abi, data, functionName: "relay" });
  return new ContractFunctionExecutionError(cause, {
    abi,
    functionName: "relay",
    args: [1n],
    contractAddress: "0x0000000000000000000000000000000000000001",
  });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { id } = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32005, message: "rate limit exceeded" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/${SECRET}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("safeChainErrorMessage", () => {
  it("the raw viem error does carry the RPC key (precondition)", async () => {
    const error = (await transportError()) as ContractFunctionExecutionError;
    expect(error.metaMessages?.[0]).toContain(SECRET);
  });

  it("keeps viem's short summary of a transport error, without the URL", async () => {
    const message = safeChainErrorMessage(await transportError());
    expect(message).not.toContain(SECRET);
    expect(message).toBe("Request exceeds defined limit.");
  });

  it("keeps the revert error name", () => {
    expect(safeChainErrorMessage(revertError())).toBe("Contract reverted: NullifierAlreadySpent");
  });

  it("redacts URLs in plain errors and handles non-errors", () => {
    expect(safeChainErrorMessage(new Error(`fetch failed for https://rpc.example.com/v2/${SECRET}`))).toBe(
      "fetch failed for https://rpc.example.com/<redacted>",
    );
    expect(safeChainErrorMessage("boom")).toBe("Unknown error");
    expect(safeChainErrorMessage(undefined)).toBe("Unknown error");
  });

  it("redacts every URL in free text", () => {
    expect(redactUrls(`a https://x.io/k/${SECRET} b wss://y.io/${SECRET}?t=1 c`)).toBe(
      "a https://x.io/<redacted> b wss://y.io/<redacted> c",
    );
  });
});

class TestRelayer extends PrivacyPoolRelayer {
  dbMock = {
    createNewRequest: vi.fn(),
    updateBroadcastedRequest: vi.fn(),
    updateFailedRequest: vi.fn(),
    recordRelayRevert: vi.fn(),
    countRelayReverts: vi.fn().mockResolvedValue(0),
    pruneOlderThan: vi.fn().mockResolvedValue({ requests: 0, reverts: 0 }),
  };
  validationError: unknown = undefined;

  constructor(sdk: Partial<SdkProviderInterface>) {
    super();
    this.sdkProvider = sdk as SdkProviderInterface;
    this.db = this.dbMock as never;
  }

  protected override async validateWithdrawal() {
    if (this.validationError !== undefined) throw this.validationError;
  }
  protected override async verifyProof() {
    return true;
  }
}

async function payload(nullifier: bigint): Promise<WithdrawalPayload> {
  const entrypoint = await new RelayerConfig().chain(CHAIN_ID).entrypointAddress();
  return {
    withdrawal: {
      processooor: entrypoint,
      data: encodeWithdrawalData({
        recipient: "0x4444444444444444444444444444444444444444",
        feeRecipient: "0x5555555555555555555555555555555555555555",
        relayFeeBPS: 100n,
      }),
    },
    proof: { proof: {} as never, publicSignals: ["0", nullifier.toString(), "1", "0", "0", "0", "0", "0"] as never },
    scope: 1n,
  } as WithdrawalPayload;
}

describe("relay responses never carry the RPC URL", () => {
  it("broadcast failure", async () => {
    const error = await transportError();
    const relayer = new TestRelayer({ broadcastWithdrawal: vi.fn().mockRejectedValue(error) });
    const result = await relayer.handleRequest(await payload(101n), CHAIN_ID);
    expect(result.success).toBe(false);
    expect(result.error).not.toContain(SECRET);
    // A provider rate limit is reported as a retryable RPC outage.
    expect(result.error).toContain("RPC_UNAVAILABLE");
    expect(JSON.stringify(relayer.dbMock.updateFailedRequest.mock.calls)).not.toContain(SECRET);
  });

  it("raw viem error thrown during validation", async () => {
    const relayer = new TestRelayer({});
    relayer.validationError = await transportError();
    const result = await relayer.handleRequest(await payload(102n), CHAIN_ID);
    expect(result.success).toBe(false);
    expect(result.error).not.toContain(SECRET);
  });

  it("revert reason is still reported", async () => {
    const relayer = new TestRelayer({ broadcastWithdrawal: vi.fn().mockRejectedValue(revertError()) });
    const result = await relayer.handleRequest(await payload(103n), CHAIN_ID);
    expect(result.error).toContain("NullifierAlreadySpent");
  });
});

describe("quote errors never carry the RPC URL", () => {
  it("uniswap quote failure", async () => {
    const error = await transportError();
    vi.spyOn(uniswapProvider, "getTokenInfo").mockResolvedValue({ address: "0x01" as Address, decimals: 18 } as never);
    vi.spyOn(uniswapProvider, "findGreatestOutputForPair").mockRejectedValue(error);

    const thrown = await uniswapProvider
      .quote({ chainId: 1 as ChainId, addressIn: "0x01" as Hex, addressOut: "0x02" as Hex, amountIn: 1n })
      .catch((e) => e);
    expect(thrown).toBeInstanceOf(BlockchainError);
    expect(JSON.stringify((thrown as BlockchainError).toJSON())).not.toContain(SECRET);
  });
});

describe("SDK read errors never carry the RPC URL", () => {
  it("scope data: keeps a readable summary, without the URL", async () => {
    const provider = new SdkProvider();
    const error = await transportError();
    vi.spyOn(provider as never, "getContractsForChain").mockResolvedValue({
      getScopeData: vi.fn().mockRejectedValue(error),
    } as never);

    const thrown = await provider.scopeData(1n, CHAIN_ID).catch((e) => e);

    const text = JSON.stringify(thrown.toJSON());
    expect(text).toContain("Failed to read scope data");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("{}");
  });

  it("scope data: an error holding bigints doesn't hide the cause", async () => {
    const provider = new SdkProvider();
    const odd = Object.assign(new Error("pool lookup failed"), { scope: 123n });
    vi.spyOn(provider as never, "getContractsForChain").mockResolvedValue({
      getScopeData: vi.fn().mockRejectedValue(odd),
    } as never);

    const thrown = await provider.scopeData(1n, CHAIN_ID).catch((e) => e);

    expect(thrown).not.toBeInstanceOf(TypeError);
    expect(JSON.stringify(thrown.toJSON())).toContain("pool lookup failed");
  });

  it("asset config", async () => {
    const provider = new SdkProvider();
    const error = await transportError();
    vi.mocked(web3Provider.client).mockResolvedValue({ readContract: vi.fn().mockRejectedValue(error) } as never);

    const thrown = await provider.getAssetConfig(CHAIN_ID, "0x1111111111111111111111111111111111111111").catch((e) => e);

    expect(JSON.stringify(thrown.toJSON())).not.toContain(SECRET);
    expect(thrown.message).not.toContain(SECRET);
  });
});

describe("logs never carry the RPC URL", () => {
  it("redacts URLs inside logged viem errors", async () => {
    const output: string[] = [];
    const capture = ((chunk: unknown) => {
      output.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream };
    for (const stream of [process.stdout, process.stderr, streams._stdout, streams._stderr]) {
      if (stream) vi.spyOn(stream, "write").mockImplementation(capture);
    }

    const logger = createModuleLogger(TestRelayer);
    logger.error("relay failed", { error: await transportError(), rpc: rpcUrl });

    const logs = output.join("");
    expect(logs).toContain("relay failed");
    expect(logs).toContain("127.0.0.1");
    expect(logs).not.toContain(SECRET);
  });
});
