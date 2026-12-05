// Anvil end-to-end: Privacy Pools withdrawal to a one-time ERC-5564 address (LOCAL ONLY, throwaway anvil keys).
//
// Real code: Entrypoint, PrivacyPoolSimple/Complex, StealthRelayer (this PR), relayer src/stealth.ts (this PR),
// @ephmoney/stealth-receive 0.3.0 (meta-address, derivation, scan, permit sweep).
// Real ZK: the production Groth16 WithdrawalVerifier (final trusted setup keys), real Poseidon commitments, real
// LeanIMT state and ASP trees, and real withdraw proofs made with snarkjs through @0xbow/privacy-pools-core-sdk
// (withdraw.wasm + withdraw.zkey). Each proof is also verified off-chain with the SDK before it is relayed.
// The ERC-5564 Announcer and ERC-6538 Registry are etched at their canonical addresses.
//
// Run: anvil --port 8571 &  then  npx tsx e2e-stealth/run.ts
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, getAddress, http, keccak256,
  encodePacked, parseAbi, parseEventLogs, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  ANNOUNCER, REGISTRY, announcementLogFilter, buildPermitSweep, encodeRegisterKeys, generateStealthKeys,
  prepareStealthTarget, resolveMetaAddress, scanAnnouncements,
} from "/workspace/tacit_stealth_spec/sdk/src/index.ts";
import {
  amountAfterFee, encodeStealthWithdrawalData, decodeStealthWithdrawalData, Erc5564AnnouncerAbi, NATIVE_ASSET,
  StealthRelayerAbi, stealthDataProblem,
} from "../packages/relayer/src/stealth.ts";
import {
  Circuits, PrivacyPoolSDK, calculateContext, generateMerkleProof, getCommitment, hashPrecommitment,
} from "../packages/relayer/node_modules/@0xbow/privacy-pools-core-sdk/dist/node/index.mjs";

const RPC = process.env.RPC || "http://127.0.0.1:8571";
const ROOT = "/workspace/vit/privacy-pools";
const CONTRACTS = `${ROOT}/packages/contracts`;
const SDK_OUT = "/workspace/tacit_stealth_spec/sdk/contracts/out";
const STUBS_OUT = "/workspace/tacit_stealth_spec/e2e/out/Stubs.sol";
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const FEE_BPS = 100n;
// Public anvil dev keys (mnemonic "test test ... junk"), never funded anywhere real
const ANVIL = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
] as const;
const [OWNER, ALICE, RELAYER, RECEIVER] = ANVIL.map((k) => privateKeyToAccount(k));
const INBOX = getAddress("0x00000000000000000000000000000000000c0ffe");

const pub = createPublicClient({ chain: foundry, transport: http(RPC) });
const wallet = (acct: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ account: acct, chain: foundry, transport: http(RPC) });
const step = (s: string, x = "") => console.log(`* ${s}${x ? ": " + x : ""}`);
const art = (p: string) => JSON.parse(readFileSync(p, "utf8"));
async function send(acct: ReturnType<typeof privateKeyToAccount>, to: Hex | undefined, data: Hex, value = 0n, gas = 3_000_000n, gasPrice?: bigint) {
  const hash = await wallet(acct).sendTransaction({ to, data, value, gas, ...(gasPrice ? { gasPrice } : {}) } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`reverted: ${hash}`);
  return r;
}
async function sendExpectRevert(acct: ReturnType<typeof privateKeyToAccount>, to: Hex, data: Hex) {
  try { await pub.call({ account: acct.address, to, data }); return false; } catch { return true; }
}
const erc20 = parseAbi([
  "function mint(address,uint256)", "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)", "function nonces(address) view returns (uint256)",
]);
const ep = parseAbi([
  "function deposit(uint256) payable returns (uint256)", "function deposit(address,uint256,uint256) returns (uint256)",
  "function updateRoot(uint256,string) returns (uint256)", "function latestRoot() view returns (uint256)",
  "function relay((address processooor, bytes data), (uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[8] pubSignals), uint256)",
]);
const poolAbi = parseAbi(["function currentRoot() view returns (uint256)", "function nonce() view returns (uint256)", "function nullifierHashes(uint256) view returns (bool)"]);
const h = (s: string) => BigInt(keccak256(new TextEncoder().encode(s))) % FIELD;

// 0. contracts
const chainId = BigInt(await pub.getChainId());
await pub.request({ method: "anvil_setCode" as never, params: [ANNOUNCER, art(`${STUBS_OUT}/Announcer.json`).deployedBytecode.object] as never });
await pub.request({ method: "anvil_setCode" as never, params: [REGISTRY, art(`${STUBS_OUT}/Registry.json`).deployedBytecode.object] as never });
const SWEEPER = getAddress((await send(OWNER, undefined, art(`${SDK_OUT}/PermitSweeper.sol/PermitSweeper.json`).bytecode.object)).contractAddress!);
mkdirSync(`${CONTRACTS}/deployments`, { recursive: true });
execFileSync("forge", ["script", "test/e2e/StealthLocal.s.sol:StealthLocal", "--rpc-url", RPC, "--private-key", ANVIL[0], "--broadcast", "--slow"], {
  cwd: CONTRACTS, stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, ANNOUNCER, FOUNDRY_REMAPPINGS: "lean-imt/=../../node_modules/@zk-kit/leanimtsol/" },
});
const D = art(`${CONTRACTS}/deployments/stealth-e2e.json`);
const TOKEN = getAddress(D.token);
const ENTRYPOINT = getAddress(D.entrypoint), STEALTH_RELAYER = getAddress(D.stealthRelayer);
step("contracts", `Entrypoint ${ENTRYPOINT}, ETH pool ${D.ethPool}, token pool ${D.tokenPool}, StealthRelayer ${STEALTH_RELAYER}, token ${TOKEN}, PermitSweeper ${SWEEPER}, Announcer ${ANNOUNCER}, ERC-6538 ${REGISTRY}`);

// 1. receiver: scheme 1 keys, registers the meta-address on ERC-6538 from its public account
const keys = generateStealthKeys();
await send(RECEIVER, REGISTRY as Hex, encodeRegisterKeys(keys.metaAddress) as Hex);
step("receiver registered", `${RECEIVER.address} -> st:eth:${keys.metaAddress.slice(0, 18)}...`);

// 2. Alice deposits ETH and tokens; the ASP postman publishes a root
// Real commitments: label = keccak256(scope, nonce) % p, commitment = Poseidon(value, label, Poseidon(nullifier, secret))
const stateLeaves: Record<string, bigint[]> = { [getAddress(D.ethPool)]: [], [getAddress(D.tokenPool)]: [] };
const aspLeaves: bigint[] = [];
async function realDeposit(pool: Hex, scope: bigint, amount: bigint, tag: string) {
  const nonce = await pub.readContract({ address: pool, abi: poolAbi, functionName: "nonce" });
  const label = BigInt(keccak256(encodePacked(["uint256", "uint256"], [scope, nonce + 1n]))) % FIELD;
  const commitment = getCommitment(amount, label, h(`nullifier-${tag}`), h(`secret-${tag}`)); // vetting fee is 0 here
  const pre = hashPrecommitment(h(`nullifier-${tag}`), h(`secret-${tag}`));
  if (pool === getAddress(D.ethPool)) {
    await send(ALICE, ENTRYPOINT, encodeFunctionData({ abi: ep, functionName: "deposit", args: [pre] }), amount);
  } else {
    await send(ALICE, ENTRYPOINT, encodeFunctionData({ abi: ep, functionName: "deposit", args: [TOKEN, amount, pre] }));
  }
  stateLeaves[getAddress(pool)].push(commitment.hash);
  aspLeaves.push(label);
  return commitment;
}
const cEth = await realDeposit(getAddress(D.ethPool), BigInt(D.ethScope), 10n ** 19n, "eth");
await send(OWNER, TOKEN, encodeFunctionData({ abi: erc20, functionName: "mint", args: [ALICE.address, 10n ** 24n] }));
await send(ALICE, TOKEN, encodeFunctionData({ abi: erc20, functionName: "approve", args: [ENTRYPOINT, 10n ** 21n] }));
const cTok = await realDeposit(getAddress(D.tokenPool), BigInt(D.tokenScope), 10n ** 21n, "tok");
// ASP postman approves both labels: the ASP root is the LeanIMT root of the approved labels
const aspRootLocal = generateMerkleProof(aspLeaves, aspLeaves[0]).root;
await send(OWNER, ENTRYPOINT, encodeFunctionData({ abi: ep, functionName: "updateRoot", args: [aspRootLocal, "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"] }));
for (const [pool, leaves] of Object.entries(stateLeaves)) {
  const onchain = await pub.readContract({ address: pool as Hex, abi: poolAbi, functionName: "currentRoot" });
  if (generateMerkleProof(leaves, leaves[0]).root !== onchain) throw new Error("state root mirror");
}
step("deposits", "10 ETH and 1000 USD Test into the pools as Poseidon commitments, local state trees match on-chain roots, ASP root over both labels set");

// 3. Alice's wallet: withdraw to the receiver's public 0x address with "one-time address" on
const ethCall = async (t: { to: string; data: string }) => (await pub.call({ to: t.to as Hex, data: t.data as Hex })).data ?? "0x";
const meta = await resolveMetaAddress(RECEIVER.address, ethCall);
if (meta !== keys.metaAddress) throw new Error("registry lookup");

const circuits = new Circuits({ browser: false });
const ppSdk = new PrivacyPoolSDK(circuits);
const pad = (xs: bigint[]) => [...xs, ...Array(32 - xs.length).fill(0n)];

// Real Groth16 withdraw proof whose public context is the hash of the stealth withdrawal
async function realProof(commitment: ReturnType<typeof getCommitment>, pool: Hex, data: Hex, scope: bigint, withdrawn: bigint, tag: string) {
  const withdrawal = { processooor: ENTRYPOINT, data };
  const context = BigInt(keccak256(encodeAbiParameters(
    [{ type: "tuple", components: [{ name: "processooor", type: "address" }, { name: "data", type: "bytes" }] }, { type: "uint256" }],
    [withdrawal, scope],
  ))) % FIELD;
  // the SDK's own calculateContext handles the stealth layout unchanged
  if (BigInt(calculateContext(withdrawal, scope as never)) !== context) throw new Error("SDK context differs");
  const leaves = stateLeaves[getAddress(pool)];
  const sp = generateMerkleProof(leaves, commitment.hash);
  const ap = generateMerkleProof(aspLeaves, commitment.preimage.label);
  const depth = (n: number) => Math.ceil(Math.log2(n)); // LeanIMT depth, same as the forge shadow trees
  const t0 = Date.now();
  const silence = process.stdout.write; process.stdout.write = (() => true) as never;
  let out;
  try {
    out = await ppSdk.proveWithdrawal(commitment, {
      context: context.toString(), withdrawalAmount: withdrawn,
      stateMerkleProof: { ...sp, index: Number.isNaN(sp.index) ? 0 : sp.index, siblings: pad(sp.siblings) },
      aspMerkleProof: { ...ap, index: Number.isNaN(ap.index) ? 0 : ap.index, siblings: pad(ap.siblings) },
      stateRoot: sp.root, stateTreeDepth: BigInt(depth(leaves.length)), aspRoot: ap.root, aspTreeDepth: BigInt(depth(aspLeaves.length)),
      newSecret: h(`new-secret-${tag}`), newNullifier: h(`new-nullifier-${tag}`),
    } as never);
  } finally { process.stdout.write = silence; }
  const ms = Date.now() - t0;
  if (!(await ppSdk.verifyWithdrawal(out))) throw new Error("off-chain verify");
  const { proof, publicSignals } = out;
  const pubSignals = publicSignals.map((x: string) => BigInt(x));
  if (pubSignals[7] !== context) throw new Error("context signal");
  return {
    ms,
    proof: {
      pA: [BigInt(proof.pi_a[0]), BigInt(proof.pi_a[1])] as const,
      pB: [[BigInt(proof.pi_b[0][1]), BigInt(proof.pi_b[0][0])], [BigInt(proof.pi_b[1][1]), BigInt(proof.pi_b[1][0])]] as const,
      pC: [BigInt(proof.pi_c[0]), BigInt(proof.pi_c[1])] as const,
      pubSignals: pubSignals as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint],
    },
  };
}

async function buildWithdrawal(commitment: ReturnType<typeof getCommitment>, asset: Hex, pool: Hex, scope: bigint, withdrawn: bigint, tag: string) {
  const t = prepareStealthTarget({ metaAddress: meta!, amount: amountAfterFee(withdrawn, FEE_BPS), token: asset === NATIVE_ASSET ? "ETH" : asset });
  const data = encodeStealthWithdrawalData({
    recipient: getAddress(t.stealthAddress), feeRecipient: RELAYER.address, relayFeeBPS: FEE_BPS,
    announcement: { schemeId: 1n, ephemeralPubKey: t.ephemeralPublicKey as Hex, metadata: t.metadata as Hex },
  });
  const { proof, ms } = await realProof(commitment, pool, data, scope, withdrawn, tag);
  const stateRoot = await pub.readContract({ address: pool, abi: poolAbi, functionName: "currentRoot" });
  const aspRoot = await pub.readContract({ address: ENTRYPOINT, abi: ep, functionName: "latestRoot" });
  if (proof.pubSignals[3] !== stateRoot || proof.pubSignals[5] !== aspRoot) throw new Error("roots");
  step(`real proof (${tag})`, `snarkjs Groth16 in ${ms} ms, verified off-chain, context = hash of the stealth withdrawal`);
  // relayer-side check from src/stealth.ts (what validateWithdrawal runs)
  const problem = stealthDataProblem(decodeStealthWithdrawalData(data)!, { asset: getAddress(asset), withdrawnValue: withdrawn });
  if (problem) throw new Error("relayer would reject: " + problem);
  return { t, withdrawal: { processooor: ENTRYPOINT, data }, proof, commitment, tag };
}

// 4A. ETH, one tx: relayer calls StealthRelayer.relayAndAnnounce
const wEth = 2n * 10n ** 18n;
const A = await buildWithdrawal(cEth, NATIVE_ASSET, getAddress(D.ethPool), BigInt(D.ethScope), wEth, "eth");
step("wallet (ETH)", `one-time address ${A.t.stealthAddress}, announcement bound into the proof context`);
const tampered = { ...A.withdrawal, data: A.withdrawal.data.replace(A.t.ephemeralPublicKey.slice(4), "11".repeat(32)) as Hex };
const rejected = await sendExpectRevert(RELAYER, STEALTH_RELAYER, encodeFunctionData({ abi: StealthRelayerAbi, functionName: "relayAndAnnounce", args: [tampered, A.proof, BigInt(D.ethScope)] }));
step("relayer swaps the ephemeral key", rejected ? "reverted (the forge test pins it to ContextMismatch)" : "NOT REVERTED");
if (!rejected) throw new Error("tamper accepted");
// swap the one-time recipient AND forge the context signal to match: only the real verifier can stop this
const thiefData = encodeStealthWithdrawalData({
  ...decodeStealthWithdrawalData(A.withdrawal.data)!, recipient: RELAYER.address,
});
const forgedCtx = BigInt(keccak256(encodeAbiParameters(
  [{ type: "tuple", components: [{ name: "processooor", type: "address" }, { name: "data", type: "bytes" }] }, { type: "uint256" }],
  [{ processooor: ENTRYPOINT, data: thiefData }, BigInt(D.ethScope)],
))) % FIELD;
const forged = { ...A.proof, pubSignals: [...A.proof.pubSignals.slice(0, 7), forgedCtx] as unknown as typeof A.proof.pubSignals };
const rejected2 = await sendExpectRevert(RELAYER, STEALTH_RELAYER, encodeFunctionData({ abi: StealthRelayerAbi, functionName: "relayAndAnnounce", args: [{ processooor: ENTRYPOINT, data: thiefData }, forged, BigInt(D.ethScope)] }));
step("relayer swaps the recipient and forges the context signal", rejected2 ? "reverted by the Groth16 verifier (forge test pins it to InvalidProof)" : "NOT REVERTED");
if (!rejected2) throw new Error("forged context accepted");
const rA = await send(RELAYER, STEALTH_RELAYER, encodeFunctionData({ abi: StealthRelayerAbi, functionName: "relayAndAnnounce", args: [A.withdrawal, A.proof, BigInt(D.ethScope)] }));
const annA = parseEventLogs({ abi: parseAbi(["event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)"]), logs: rA.logs });
step("relayed + announced in 1 tx", `gas ${rA.gasUsed} (incl. on-chain Groth16 verify), ${annA.length} announcement, stealth ETH ${await pub.getBalance({ address: A.t.stealthAddress as Hex })}, nullifier spent ${await pub.readContract({ address: getAddress(D.ethPool), abi: poolAbi, functionName: "nullifierHashes", args: [A.proof.pubSignals[1]] })}`);

// 4B. ERC-20, two txs (relayer fallback without the periphery): Entrypoint.relay, then Announcer.announce
const wTok = 250n * 10n ** 18n;
const B = await buildWithdrawal(cTok, TOKEN, getAddress(D.tokenPool), BigInt(D.tokenScope), wTok, "tok");
step("wallet (ERC-20)", `one-time address ${B.t.stealthAddress}`);
const rB1 = await send(RELAYER, ENTRYPOINT, encodeFunctionData({ abi: ep, functionName: "relay", args: [B.withdrawal, B.proof, BigInt(D.tokenScope)] }));
const sB = decodeStealthWithdrawalData(B.withdrawal.data)!;
const rB2 = await send(RELAYER, ANNOUNCER as Hex, encodeFunctionData({ abi: Erc5564AnnouncerAbi, functionName: "announce", args: [sB.announcement.schemeId, sB.recipient, sB.announcement.ephemeralPubKey, sB.announcement.metadata] }));
step("relayed then announced (2 txs)", `gas ${rB1.gasUsed} + ${rB2.gasUsed}, stealth USD ${await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [B.t.stealthAddress as Hex] })}, stealth ETH ${await pub.getBalance({ address: B.t.stealthAddress as Hex })}`);

// 5. receiver scans the Announcer with its view key and recovers both one-time keys
const f = announcementLogFilter({ fromBlock: 0 });
const logs = await pub.request({ method: "eth_getLogs", params: [f as never] });
const hits = scanAnnouncements(logs as never, keys);
step("receiver scan", `${logs.length} announcements, ${hits.length} are mine: ${hits.map((x) => `${x.token} ${x.amount}`).join(", ")}`);
if (hits.length !== 2) throw new Error("scan");
const hEth = hits.find((x) => x.token === "ETH")!, hTok = hits.find((x) => x.token !== "ETH")!;
for (const x of hits) if (privateKeyToAccount(x.stealthPrivateKey as Hex).address !== getAddress(x.stealthAddress)) throw new Error("key mismatch");

// 6A. ETH: the one-time address holds ETH, so it pays its own gas to move out
const sk = privateKeyToAccount(hEth.stealthPrivateKey as Hex);
const balEth = await pub.getBalance({ address: sk.address });
const gasPrice = await pub.getGasPrice();
await send(sk, INBOX, "0x", balEth - 21_000n * gasPrice, 21_000n, gasPrice);
step("ETH moved out by the one-time key", `inbox ETH ${await pub.getBalance({ address: INBOX })}`);

// 6B. ERC-20: 0 ETH at the one-time address; ERC-2612 permit sweep, relayer submits and takes a fee in the token
const nonce = await pub.readContract({ address: TOKEN, abi: erc20, functionName: "nonces", args: [hTok.stealthAddress as Hex] });
const value = BigInt(hTok.amount!);
const sw = buildPermitSweep({
  stealthPrivateKey: hTok.stealthPrivateKey, sweeper: SWEEPER, chainId, token: { name: "USD Test", address: TOKEN },
  permitNonce: nonce, to: INBOX, value, fee: 10n ** 18n, feeRecipient: RELAYER.address, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
});
const rS = await send(RELAYER, sw.tx.to as Hex, sw.tx.data as Hex);
step("permit sweep (0 ETH at stealth)", `gas ${rS.gasUsed} paid by relayer, inbox USD ${await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [INBOX] })}, left at stealth ${await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [hTok.stealthAddress as Hex] })}`);

console.log("E2E OK");
process.exit(0); // snarkjs keeps its bn128 worker threads alive
