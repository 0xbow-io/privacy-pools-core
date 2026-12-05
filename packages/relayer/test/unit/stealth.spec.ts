import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/config/index.js", () => ({
  CONFIG: { defaults: {}, chains: [] },
  getFeeReceiverAddress: vi.fn(),
  getSignerPrivateKey: vi.fn(),
}));
import { decodeAbiParameters, getAddress } from "viem";
import {
  amountAfterFee,
  buildStealthMetadata,
  decodeStealthWithdrawalData,
  encodeStealthWithdrawalData,
  NATIVE_ASSET,
  stealthDataProblem,
} from "../../src/stealth.js";
import { decodeWithdrawalData, encodeWithdrawalData } from "../../src/utils.js";
import { FeeDataAbi } from "../../src/types/abi.types.js";

// ERC-5564 worked example from @ephmoney/stealth-receive (demo keys, never funded)
const STEALTH = getAddress("0xF236126F35184De906A7Cdeb00432a682F8352F4");
const EPH_PUB = "0x0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555d" as const;
const FEE = getAddress("0x1212121212121212121212121212121212121212");
const TOKEN = getAddress("0x1111111111111111111111111111111111111111");

function sample(asset = NATIVE_ASSET, withdrawn = 10n ** 18n, bps = 100n) {
  return {
    recipient: STEALTH,
    feeRecipient: FEE,
    relayFeeBPS: bps,
    announcement: {
      schemeId: 1n,
      ephemeralPubKey: EPH_PUB,
      metadata: buildStealthMetadata("0xc1", asset, amountAfterFee(withdrawn, bps)),
    },
  };
}

describe("stealth withdrawal data", () => {
  it("starts with exactly the plain RelayData encoding", () => {
    const d = sample();
    const data = encodeStealthWithdrawalData(d);
    const plain = encodeWithdrawalData({ recipient: STEALTH, feeRecipient: FEE, relayFeeBPS: 100n });
    expect(data.slice(0, plain.length)).toBe(plain);
  });

  it("is still readable by the existing decoder (viem ignores the tail)", () => {
    const data = encodeStealthWithdrawalData(sample());
    expect(decodeWithdrawalData(data)).toEqual({ recipient: STEALTH, feeRecipient: FEE, relayFeeBPS: 100n });
    const [rd] = decodeAbiParameters(FeeDataAbi, data);
    expect(rd.recipient).toBe(STEALTH);
  });

  it("round trips and returns null for plain data", () => {
    const d = sample();
    expect(decodeStealthWithdrawalData(encodeStealthWithdrawalData(d))).toEqual(d);
    const plain = encodeWithdrawalData({ recipient: STEALTH, feeRecipient: FEE, relayFeeBPS: 100n });
    expect(decodeStealthWithdrawalData(plain)).toBeNull();
  });

  it("builds 57 byte ERC-5564 metadata for ETH and ERC-20", () => {
    const eth = buildStealthMetadata("0xc1", NATIVE_ASSET, 5n);
    expect(eth.length).toBe(2 + 57 * 2);
    expect(eth.slice(0, 12)).toBe("0xc1eeeeeeee");
    const erc = buildStealthMetadata("0xc1", TOKEN, 5n);
    expect(erc.slice(0, 12)).toBe("0xc1a9059cbb");
    expect(erc.slice(12, 52)).toBe(TOKEN.slice(2).toLowerCase());
  });
});

describe("stealthDataProblem", () => {
  const W = 10n ** 18n;
  it("accepts a correct announcement", () => {
    expect(stealthDataProblem(sample(), { asset: NATIVE_ASSET, withdrawnValue: W })).toBeNull();
    expect(stealthDataProblem(sample(TOKEN), { asset: TOKEN, withdrawnValue: W })).toBeNull();
  });
  it("rejects a wrong amount", () => {
    expect(stealthDataProblem(sample(), { asset: NATIVE_ASSET, withdrawnValue: W + 1n })).toMatch(/amount/);
  });
  it("rejects a wrong asset", () => {
    expect(stealthDataProblem(sample(), { asset: TOKEN, withdrawnValue: W })).toMatch(/selector|token/);
  });
  it("rejects a bad scheme 1 key", () => {
    const d = sample();
    d.announcement.ephemeralPubKey = "0x04" as never;
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toMatch(/33 byte/);
    d.announcement.ephemeralPubKey = `0x05${EPH_PUB.slice(4)}` as never;
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toMatch(/compressed/);
  });
  it("accepts a view tag only metadata", () => {
    const d = sample();
    d.announcement.metadata = "0xc1";
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toBeNull();
  });
});
