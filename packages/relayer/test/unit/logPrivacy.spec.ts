import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { Address } from "viem";
import {
  ErrorCode,
  RateLimitError,
  WithdrawalValidationError,
} from "../../src/exceptions/base.exception.js";
import { relayQuoteHandler, relayRequestHandler } from "../../src/handlers/index.js";
import { WithdrawalPayload } from "../../src/interfaces/relayer/request.js";
import { errorHandlerMiddleware } from "../../src/middlewares/base.js";
import { sdkProvider, web3Provider } from "../../src/providers/index.js";
import { PrivacyPoolRelayer } from "../../src/services/privacyPoolRelayer.service.js";
import { privacyPoolRelayer, quoteService } from "../../src/services/index.js";
import { ChainId } from "../../src/types.js";
import { RelayerDatabase } from "../../src/types/db.types.js";
import { encodeWithdrawalData } from "../../src/utils.js";

const RECIPIENT = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a" as Address;
const ASSET = "0x1111111111111111111111111111111111111111" as Address; // in config.test.json
const TX_HASH = "0x5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c";
const SIGNATURE = `0x${"9d".repeat(65)}`;
const AMOUNT = 123456789123n;
const NULLIFIER = "987654321987654321";

/** Collects everything written to stdout/stderr, where winston logs go. */
function captureLogs(): () => string {
  const output: string[] = [];
  const capture = (chunk: unknown) => {
    output.push(String(chunk));
    return true;
  };
  const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream };
  for (const stream of [process.stdout, process.stderr, streams._stdout, streams._stderr]) {
    if (stream) vi.spyOn(stream, "write").mockImplementation(capture as never);
  }
  return () => output.join("");
}

function resMock() {
  const res = {
    status: vi.fn(() => res),
    json: vi.fn(() => res),
    locals: { marshalResponse: vi.fn((x: unknown) => x) },
  };
  return res;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("log level", () => {
  it("defaults to info, so debug logs (with request data) are off", async () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.resetModules();
    const { createModuleLogger } = await import("../../src/logger/index.js");
    const logs = captureLogs();

    const logger = createModuleLogger(captureLogs);
    logger.debug("debug-marker");
    logger.info("info-marker");

    expect(logs()).toContain("info-marker");
    expect(logs()).not.toContain("debug-marker");
  });
});

describe("relay request log", () => {
  it("logs the request id and outcome, not the recipient, commitment or tx hash", async () => {
    const data = encodeWithdrawalData({
      recipient: RECIPIENT,
      feeRecipient: "0x1212121212121212121212121212121212121212",
      relayFeeBPS: 3000n, // high enough to also hit the fee warning
    });
    const body = {
      withdrawal: { processooor: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789", data },
      proof: {
        pi_a: ["0", "0", "0"],
        pi_b: [["0", "0"], ["0", "0"], ["0", "0"]],
        pi_c: ["0", "0", "0"],
        protocol: "groth16",
        curve: "bn128",
      },
      publicSignals: ["0", NULLIFIER, AMOUNT.toString(), "0", "0", "0", "0", "0"],
      chainId: 31337,
      scope: "0",
      feeCommitment: {
        withdrawalData: data,
        asset: ASSET,
        expiration: Date.now() + 60_000,
        amount: AMOUNT.toString(),
        extraGas: false,
        signedRelayerCommitment: SIGNATURE,
      },
    };
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(1_000_000_000n);
    vi.spyOn(privacyPoolRelayer, "handleRequest").mockResolvedValue({
      success: true,
      txHash: TX_HASH,
      requestId: "req-marker",
      timestamp: 0,
    });
    const logs = captureLogs();

    const next = vi.fn();
    await relayRequestHandler({ body } as never, resMock() as never, next);

    expect(next.mock.calls[0]?.[0]).toBeUndefined(); // no error
    const out = logs();
    expect(out).toContain("req-marker");
    expect(out).toContain("Relay fee is at least twice the base fee");
    for (const secret of [RECIPIENT.slice(2), TX_HASH.slice(2), SIGNATURE.slice(2, 40), AMOUNT.toString(), NULLIFIER]) {
      expect(out.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});

describe("quote log", () => {
  function mockQuote(feeBPS: bigint, maxRelayFeeBPS: bigint) {
    vi.spyOn(quoteService, "quoteFeeBPSNative").mockResolvedValue({
      feeBPS,
      gasPrice: 1n,
      relayTxCost: 1n,
      path: [],
    } as never);
    vi.spyOn(sdkProvider, "getAssetConfig").mockResolvedValue({
      pool: "0x2222222222222222222222222222222222222222",
      minimumDepositAmount: 0n,
      vettingFeeBPS: 100n,
      maxRelayFeeBPS,
    });
  }
  const req = () => ({ body: { chainId: 31337, amount: AMOUNT, asset: ASSET } }) as never;

  it("does not log the quoted amount", async () => {
    mockQuote(2500n, 10_000n);
    const logs = captureLogs();

    await relayQuoteHandler(req(), resMock() as never, vi.fn());

    expect(logs()).toContain("Quote generated");
    expect(logs()).not.toContain(AMOUNT.toString());
  });

  it("does not log the amount when the fee exceeds the cap", async () => {
    mockQuote(2500n, 2000n);
    const logs = captureLogs();

    await relayQuoteHandler(req(), resMock() as never, vi.fn());

    expect(logs()).toContain("max relay fee");
    expect(logs()).not.toContain(AMOUNT.toString());
  });
});

describe("error handler log", () => {
  it("logs a client error's code and message, not its details", () => {
    const logs = captureLogs();
    const res = resMock();

    errorHandlerMiddleware(
      WithdrawalValidationError.revertLimitReached(`nullifier ${NULLIFIER}`),
      {} as never,
      res as never,
      vi.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(422);
    expect(logs()).toContain(ErrorCode.RELAY_REVERT_LIMIT);
    expect(logs()).not.toContain(NULLIFIER);
  });

  it("does not log every rate-limited request", () => {
    const logs = captureLogs();
    const res = resMock();

    errorHandlerMiddleware(RateLimitError.tooManyRequests("quote", 30), {} as never, res as never, vi.fn());

    expect(res.status).toHaveBeenCalledWith(429);
    expect(logs()).toBe("");
  });
});

describe("rejected relay request log", () => {
  class TestRelayer extends PrivacyPoolRelayer {
    constructor() {
      super();
      this.db = {} as RelayerDatabase;
    }
    protected override async validateWithdrawal(): Promise<void> {
      throw WithdrawalValidationError.revertLimitReached(`nullifier ${NULLIFIER}`);
    }
  }

  it("logs the error code only", async () => {
    vi.spyOn(TestRelayer.prototype as never, "assertBelowRevertLimit").mockResolvedValue(undefined as never);
    const logs = captureLogs();

    const result = await new TestRelayer().handleRequest(
      {
        withdrawal: { processooor: ASSET, data: "0x" },
        proof: { proof: {} as never, publicSignals: ["0", NULLIFIER, "1", "0", "0", "0", "0", "0"] as never },
        scope: 1n,
      } as WithdrawalPayload,
      31337 as ChainId,
    );

    expect(result.success).toBe(false);
    expect(logs()).toContain(ErrorCode.RELAY_REVERT_LIMIT);
    expect(logs()).not.toContain(NULLIFIER);
  });
});
