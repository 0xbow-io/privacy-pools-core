import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../src/services/privacyPoolRelayer.service.js");
vi.mock("../../src/providers/web3.provider.js");

import { relayRequestHandler } from "../../src/handlers/index.js";
import { ConfigError, ValidationError, ErrorCode } from "../../src/exceptions/base.exception.js";
import { privacyPoolRelayer } from "../../src/services/index.js";
import { web3Provider } from "../../src/providers/index.js";
import { encodeWithdrawalData } from "../../src/utils.js";

// Create valid withdrawal data
const validWithdrawalData = encodeWithdrawalData({
  recipient: "0x1111111111111111111111111111111111111111",
  feeRecipient: "0x1212121212121212121212121212121212121212", 
  relayFeeBPS: 1000n
});

const withdrawalPayload = {
  withdrawal: {
    processooor: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
    data: validWithdrawalData,
  },
  proof: {
    pi_a: ["0", "0", "0"],
    pi_b: [
      ["0", "0"],
      ["0", "0"],
      ["0", "0"],
    ],
    pi_c: ["0", "0", "0"],
    protocol: "groth16",
    curve: "bn128",
  },
  publicSignals: ["0", "0", "0", "0", "0", "0", "0", "0"],
  chainId: 31337,
  scope: "0",
  feeCommitment: {
    withdrawalData: validWithdrawalData,
    asset: "0x1111111111111111111111111111111111111111",
    expiration: Date.now() + 60000,
    amount: "1000",
    extraGas: false,
    signedRelayerCommitment: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef1b",
  },
};

function newResMock() {
  const obj = vi.fn();
  const attrs = {
    status: vi.fn(() => newResMock()),
    json: vi.fn(() => newResMock()),
    locals: {
      marshalResponse: vi.fn(() => newResMock()),
    }
  };
  return Object.assign(obj, attrs);
}

describe("relayRequestHandler", () => {

  let resMock = newResMock();
  let nextMock= vi.fn();

  afterEach(() => {
    vi.clearAllMocks();
  })

  beforeEach(() => {
    resMock = newResMock();
    nextMock = vi.fn();
  });

  it("empty body raises validation error", async () => {
    const req = { body: {} };
    await relayRequestHandler(req, resMock, nextMock);
    expect(nextMock.mock.calls[0][0]).toBeInstanceOf(ValidationError)
  });

  it("gas price below max is ok", async () => {
    const req = { body: { ...withdrawalPayload } };
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(2000000000n);  // max_gas_price == 5000000000
    vi.spyOn(privacyPoolRelayer, "handleRequest").mockResolvedValue(undefined);
    await relayRequestHandler(req, resMock, nextMock);
    expect(nextMock.mock.calls[0][0]).toEqual(undefined)
    expect(resMock.status.mock.calls[0][0]).toEqual(200)
  });

  it("gas price above max is rejected", async () => {
    const req = { body: { ...withdrawalPayload } };
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(10000000000n);  // max_gas_price == 5000000000
    vi.spyOn(privacyPoolRelayer, "handleRequest").mockResolvedValue(undefined);
    await relayRequestHandler(req, resMock, nextMock);
    const error = nextMock.mock.calls[0][0]
    console.log(error)
    expect(error).toBeInstanceOf(ConfigError)
    expect(error.code).toEqual(ErrorCode.MAX_GAS_PRICE);
  });

  // The relay is already on-chain when the handler logs it: a missing or
  // unknown fee commitment must not turn a successful withdrawal into an error.
  it("returns 200 for a relayed request without a fee commitment", async () => {
    const { feeCommitment: _omit, ...withoutCommitment } = withdrawalPayload;
    const req = { body: { ...withoutCommitment } };
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(2000000000n);
    vi.spyOn(privacyPoolRelayer, "handleRequest").mockResolvedValue(undefined);
    await relayRequestHandler(req, resMock, nextMock);
    expect(nextMock.mock.calls[0][0]).toEqual(undefined);
    expect(resMock.status.mock.calls[0][0]).toEqual(200);
  });

  it("returns 200 when post-relay bookkeeping fails (asset not in config)", async () => {
    const req = {
      body: {
        ...withdrawalPayload,
        feeCommitment: { ...withdrawalPayload.feeCommitment, asset: "0x9999999999999999999999999999999999999999" },
      },
    };
    vi.spyOn(web3Provider, "getGasPrice").mockResolvedValue(2000000000n);
    vi.spyOn(privacyPoolRelayer, "handleRequest").mockResolvedValue(undefined);
    await relayRequestHandler(req, resMock, nextMock);
    expect(nextMock.mock.calls[0][0]).toEqual(undefined);
    expect(resMock.status.mock.calls[0][0]).toEqual(200);
  });

});
