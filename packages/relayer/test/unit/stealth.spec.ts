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
// ERC-8441 scheme 3 vector (same as the forge test): epk || ML-KEM-768 ciphertext, 1121 bytes
const STEALTH_PQ = getAddress("0xD06c4839668c2D48D64fc81fEeb729B7379a3beD");
const EPH_PUB_PQ = "0x02e5d883c83e33097990ba80629286212784ce5442c9ff47b00023fb6187cb0b47542b40676a4ea981bd1ae9ce9a5592dfbe5d943c5a6802d4fbaeeb8ebd7290f6ba2b5e6c4b846c10baf3d9dfe6cdad36f65dd73ce490a165fb462eb6a75d02efc2cfcadb62d8f3dddb4f4d4767ce4584a3800f5bce9e3637011263ec82ccc8150fffd38bc16a3b31d525b275ab4a1a98964b28e8e9ec74a42c8d11aa2f0bff979ec3f8aee63351da1c79289d68c46c6f213cf5c61ee13a400f53a33e6fda81aac4726cb28cd48ce90675bbb3ca01b8fb9eb965a08188ce5bf919cadfa4fc4649999f6dac5355c6aae4fb889e009940e725ead228a97ea5f3022593135f83061d1fc36bc230ecb613e4c0fb2b92592f4e35b2428c2395b216715fa390dd43a02259e3cb4a3083b280b3afc3931a6b0e1e0659b8f5e002a5bad814cc3e70d71f149c63039f5aae851d1a24b9ce7e9855944cf29a5b3adf2966e52820c016913c804bab38b98f09e5e95d2a82e04c7c02fa527cc9bec5b78aa9bae88251339666d3471ce06d018c40eefb28086f41836fb976341a38597eb60f537609554acd0fb52d0ea2c609aafa4542590ea09dbd38c2bac138797aebb92b8c094ef847ab18949a9e3fe0e4583ebd2782d24381ec9e91f7034e97f6f1ae02527e885032d4b0722b135ef7c6feab76c4ba7ff5ba23979c0d9d1275b3cc3e31e67c2c875ac17ec89b054520899817c979333ad2f0058d77baa5fcbd91f29c146bc5dc2aadf4f9c6ac9d6ce9606d7db4efd49452c07a3ff22373812037bb2aaf8f760056f8f57977dc70244193d46eeeb1151200a9e1ccd650009e90f17b784e60aba803f92f6db72e54cabdb6bcf87671e5374a977c6e752763e7ff48703713d36f8a6258573f8fea8eae5b3662b73ad24a77747e35678b5659832cc323a89eebb8034d8ec507e346e709d0b04e99302e95f97a671c3b051fbd067a518b39dcced6d77dea4318d20408792a010b43cd45ba5ccdb3c796cbd09fc82d5abca09d2f9ce847e92eac042b61a0c0b50d11a24b554bb83d31c3ba06e0a6448feec3a8f4125797bf8b21a25f8e197fda1fc0417b2ac8d4adcec50a9a364352b01ff0decd08e40069d910672908b015e13b6669502d97c02e04f946cbc1bc32b68f74ca8b71a9d9457c65b1ce204e362bffeee8ac2b786e0cd072e3778c2217852291a68e7fb1e9c9b3f642369ec78d39fafcc70d0529411b1806c7c30d7dc738645505126325eff65e2fb941db6a86f6a97b74aa7331d44adc68e706e1ce2786c11f8e7ed4b1dfbf388587859e2c8ba799b2f6437ad243db48d937bdce0f563db200e2547a6505f8c8b078bd8abae7051a72b9797155764f0b41594a9f7e9b166b1cf2d6c351cf716c54e13a591e69759300bb4fe3b13a2ca2c66fbded2ddc96852ab733e6ce182ebde8191084a9b055f98644fdf823913caf1d16e60d9c1b77641731cc24f329ca492e3ed56e30c81bdc72779674fbe3e7dc982404d6ae0261538bdaa01e07983f4b66f06883926a8e43f3a6f19c2adde6f305ca84122a9ca6562ed93786a012997bd0ca" as const;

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
  it("accepts an ERC-8441 scheme 3 announcement and checks its length and epk", () => {
    const d = sample();
    d.recipient = STEALTH_PQ;
    d.announcement.schemeId = 3n;
    d.announcement.ephemeralPubKey = EPH_PUB_PQ as never;
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toBeNull();
    expect(decodeStealthWithdrawalData(encodeStealthWithdrawalData(d))).toEqual(d);
    d.announcement.ephemeralPubKey = EPH_PUB_PQ.slice(0, -2) as never;
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toMatch(/1121 byte/);
    d.announcement.ephemeralPubKey = `0x05${EPH_PUB_PQ.slice(4)}` as never;
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toMatch(/compressed/);
  });
  it("accepts a view tag only metadata", () => {
    const d = sample();
    d.announcement.metadata = "0xc1";
    expect(stealthDataProblem(d, { asset: NATIVE_ASSET, withdrawnValue: W })).toBeNull();
  });
});
