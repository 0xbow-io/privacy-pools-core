/**
 * Stealth withdrawals (ERC-5564 / ERC-6538).
 *
 * Withdrawal data layout: abi.encode(RelayData, StealthAnnouncement).
 * The first 96 bytes are exactly abi.encode(RelayData), so Entrypoint.relay and decodeWithdrawalData read it
 * unchanged. The whole data blob is bound into the proof context, so the relayer cannot change the announcement.
 *
 * The relayer cannot check that the stealth address really belongs to a meta-address (that needs the
 * receiver's view key). It only checks that the announcement is well formed and matches the withdrawal.
 */
import { Address, decodeAbiParameters, encodeAbiParameters, getAddress, Hex, isHex, size } from "viem";

/** Canonical ERC-5564 Announcer (CREATE2, same address on every chain it is deployed on). */
export const ERC5564_ANNOUNCER: Address = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";
export const SCHEME_SECP256K1 = 1n;
/** ERC-8441 hybrid ML-KEM-768 + secp256k1 */
export const SCHEME_HYBRID_MLKEM768 = 3n;
export const ETH_SELECTOR = "0xeeeeeeee";
export const ERC20_TRANSFER_SELECTOR = "0xa9059cbb";
export const NATIVE_ASSET: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const RelayDataComponents = [
  { name: "recipient", type: "address" },
  { name: "feeRecipient", type: "address" },
  { name: "relayFeeBPS", type: "uint256" },
] as const;

const AnnouncementComponents = [
  { name: "schemeId", type: "uint256" },
  { name: "ephemeralPubKey", type: "bytes" },
  { name: "metadata", type: "bytes" },
] as const;

export const StealthWithdrawalDataAbi = [
  { name: "relayData", type: "tuple", components: RelayDataComponents },
  { name: "announcement", type: "tuple", components: AnnouncementComponents },
] as const;

export const Erc5564AnnouncerAbi = [
  {
    type: "function",
    name: "announce",
    stateMutability: "nonpayable",
    inputs: [
      { name: "schemeId", type: "uint256" },
      { name: "stealthAddress", type: "address" },
      { name: "ephemeralPubKey", type: "bytes" },
      { name: "metadata", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const WithdrawalComponents = [
  { name: "processooor", type: "address" },
  { name: "data", type: "bytes" },
] as const;

const WithdrawProofComponents = [
  { name: "pA", type: "uint256[2]" },
  { name: "pB", type: "uint256[2][2]" },
  { name: "pC", type: "uint256[2]" },
  { name: "pubSignals", type: "uint256[8]" },
] as const;

export const StealthRelayerAbi = [
  {
    type: "function",
    name: "relayAndAnnounce",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_withdrawal", type: "tuple", components: WithdrawalComponents },
      { name: "_proof", type: "tuple", components: WithdrawProofComponents },
      { name: "_scope", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

export interface StealthAnnouncement {
  schemeId: bigint;
  ephemeralPubKey: Hex;
  metadata: Hex;
}

export interface StealthWithdrawalData {
  recipient: Address;
  feeRecipient: Address;
  relayFeeBPS: bigint;
  announcement: StealthAnnouncement;
}

const RELAY_DATA_BYTES = 96;

export function amountAfterFee(withdrawn: bigint, relayFeeBPS: bigint): bigint {
  return withdrawn - (withdrawn * relayFeeBPS) / 10_000n;
}

/** ERC-5564 metadata: view tag (1 B) || selector (4 B) || token (20 B) || amount (32 B). */
export function buildStealthMetadata(viewTag: Hex, asset: Address, amount: bigint): Hex {
  if (!isHex(viewTag) || size(viewTag) !== 1) throw new Error("view tag must be 1 byte");
  const native = getAddress(asset) === getAddress(NATIVE_ASSET);
  const sel = native ? ETH_SELECTOR : ERC20_TRANSFER_SELECTOR;
  return `0x${viewTag.slice(2)}${sel.slice(2)}${getAddress(asset).slice(2).toLowerCase()}${amount
    .toString(16)
    .padStart(64, "0")}` as Hex;
}

export function encodeStealthWithdrawalData(d: StealthWithdrawalData): Hex {
  return encodeAbiParameters(StealthWithdrawalDataAbi, [
    { recipient: d.recipient, feeRecipient: d.feeRecipient, relayFeeBPS: d.relayFeeBPS },
    d.announcement,
  ]);
}

/** Returns null for plain RelayData (exactly 96 bytes). Throws if there is a tail that does not decode. */
export function decodeStealthWithdrawalData(data: Hex): StealthWithdrawalData | null {
  if (size(data) <= RELAY_DATA_BYTES) return null;
  const [rd, ann] = decodeAbiParameters(StealthWithdrawalDataAbi, data);
  return {
    recipient: rd.recipient,
    feeRecipient: rd.feeRecipient,
    relayFeeBPS: rd.relayFeeBPS,
    announcement: { schemeId: ann.schemeId, ephemeralPubKey: ann.ephemeralPubKey, metadata: ann.metadata },
  };
}

/**
 * Checks a stealth withdrawal before the relayer spends gas on it. Returns a reason string, or null if ok.
 * Mirrors StealthRelayer.decodeStealthData and adds the checks only the relayer can do off-chain
 * (metadata names the pool asset and the exact amount the recipient will get).
 */
export function stealthDataProblem(
  d: StealthWithdrawalData,
  ctx: { asset: Address; withdrawnValue: bigint },
): string | null {
  const { schemeId, ephemeralPubKey, metadata } = d.announcement;
  if (schemeId === 0n) return "schemeId must be non-zero";
  if (size(ephemeralPubKey) === 0) return "empty ephemeral public key";
  if (schemeId === SCHEME_SECP256K1) {
    if (size(ephemeralPubKey) !== 33) return "scheme 1 needs a 33 byte compressed ephemeral public key";
    const prefix = ephemeralPubKey.slice(2, 4);
    if (prefix !== "02" && prefix !== "03") return "ephemeral public key is not a compressed secp256k1 point";
  }
  if (schemeId === SCHEME_HYBRID_MLKEM768) {
    // ERC-8441: epk (33 B compressed secp256k1) || ML-KEM-768 ciphertext (1088 B)
    if (size(ephemeralPubKey) !== 1121) return "scheme 3 needs a 1121 byte ephemeral key (epk || ML-KEM-768 ciphertext)";
    const prefix = ephemeralPubKey.slice(2, 4);
    if (prefix !== "02" && prefix !== "03") return "scheme 3 epk is not a compressed secp256k1 point";
  }
  if (size(metadata) === 0) return "metadata must start with the view tag";
  if (size(metadata) >= 57) {
    const sel = `0x${metadata.slice(4, 12)}`;
    const token = getAddress(`0x${metadata.slice(12, 52)}`);
    const amount = BigInt(`0x${metadata.slice(52, 116)}`);
    const native = getAddress(ctx.asset) === getAddress(NATIVE_ASSET);
    if (sel !== (native ? ETH_SELECTOR : ERC20_TRANSFER_SELECTOR)) return "metadata selector does not match the pool asset";
    if (token !== getAddress(ctx.asset)) return "metadata token does not match the pool asset";
    const expected = amountAfterFee(ctx.withdrawnValue, d.relayFeeBPS);
    if (amount !== expected) return `metadata amount ${amount} does not match the amount after fees ${expected}`;
  }
  return null;
}

type SnarkProofLike = {
  proof: { pi_a?: (string | bigint)[]; pi_b?: (string | bigint)[][]; pi_c?: (string | bigint)[] };
  publicSignals: (string | bigint)[];
};

/** Same formatting as the SDK ContractInteractionsService (note the pB coordinate swap for the EVM verifier). */
export function formatWithdrawProof(p: SnarkProofLike) {
  const b = (x: string | bigint | undefined) => BigInt(x ?? 0);
  return {
    pA: [b(p.proof.pi_a?.[0]), b(p.proof.pi_a?.[1])] as const,
    pB: [
      [b(p.proof.pi_b?.[0]?.[1]), b(p.proof.pi_b?.[0]?.[0])] as const,
      [b(p.proof.pi_b?.[1]?.[1]), b(p.proof.pi_b?.[1]?.[0])] as const,
    ] as const,
    pC: [b(p.proof.pi_c?.[0]), b(p.proof.pi_c?.[1])] as const,
    pubSignals: p.publicSignals.map(b) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint],
  };
}
