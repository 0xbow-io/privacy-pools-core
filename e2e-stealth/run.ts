// End-to-end: Privacy Pools withdrawal to a one-time ERC-5564 address, scheme 1 (secp256k1) and ERC-8441 scheme 3
// (ML-KEM-768 + secp256k1). Runs on local anvil (public anvil dev keys) or, with SEPOLIA=1, deploys a fresh test
// instance on Sepolia with a gitignored demo key (e2e-stealth/.sepolia-demo.key). Any other chain id is refused.
//
// Real code: Entrypoint, PrivacyPoolSimple/Complex, StealthRelayer (this PR), relayer src/stealth.ts (this PR),
// a small MIT ERC-5564 helper library, imported by local path (meta-address, derivation, scan, permit sweep).
// Real ZK: the production Groth16 WithdrawalVerifier (final trusted setup keys), real Poseidon commitments, real
// LeanIMT state and ASP trees, and real withdraw proofs made with snarkjs through @0xbow/privacy-pools-core-sdk
// (withdraw.wasm + withdraw.zkey). Each proof is also verified off-chain with the SDK before it is relayed.
// The ERC-5564 Announcer and ERC-6538 Registry are etched at their canonical addresses.
//
// Run: anvil --port 8571 &  then  npx tsx e2e-stealth/run.ts
// Sepolia: SEPOLIA=1 RPC=<sepolia rpc> npx tsx e2e-stealth/run.ts   (never prints a key)
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, getAddress, http, keccak256,
  decodeAbiParameters, encodePacked, hexToBytes, parseAbi, parseEventLogs, size, toHex, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry, sepolia } from "viem/chains";
import {
  bindScanner, decodeAnnouncementLog, decodeStealthMetaAddressResult, deriveKeys, encodeRegisterKeys as encodeRegisterKeys3,
  encodeStealthMetaAddressOf, generateStealthAddress, scanAnnouncements as scanAnnouncements3, spendKey,
} from "/workspace/t876/erc8441-ts/src/index.ts";
import {
  ANNOUNCER, REGISTRY, announcementLogFilter, buildPermitSweep, encodeRegisterKeys, generateStealthKeys,
  prepareStealthTarget, resolveMetaAddress, scanAnnouncements,
} from "/workspace/tacit_stealth_spec/sdk/src/index.ts";
import {
  amountAfterFee, buildStealthMetadata, encodeStealthWithdrawalData, decodeStealthWithdrawalData, Erc5564AnnouncerAbi, NATIVE_ASSET,
  StealthRelayerAbi, stealthDataProblem,
} from "../packages/relayer/src/stealth.ts";
import {
  Circuits, PrivacyPoolSDK, calculateContext, generateMerkleProof, getCommitment, hashPrecommitment,
} from "../packages/relayer/node_modules/@0xbow/privacy-pools-core-sdk/dist/node/index.mjs";

const SEPOLIA = process.env.SEPOLIA === "1";
const RPC = process.env.RPC || (SEPOLIA ? "https://ethereum-sepolia-rpc.publicnode.com" : "http://127.0.0.1:8571");
const CHAIN = SEPOLIA ? sepolia : foundry;
const EXPLORER = SEPOLIA && !/127\.0\.0\.1|localhost/.test(RPC) ? "https://sepolia.etherscan.io" : ""; // no links on a local fork
// on anvil the Announcer and Registry get the canonical runtime code read from Sepolia (stubs if offline)
const SEPOLIA_READ_RPC = process.env.SEPOLIA_READ_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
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
const ANVIL_PQ_RECEIVER = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as const; // anvil dev key 4
const DEMO_KEY = SEPOLIA ? (readFileSync(`${import.meta.dirname}/.sepolia-demo.key`, "utf8").trim() as Hex) : undefined;
// Sepolia: owner, depositor and relayer are the one demo key; the two receivers are fresh throwaway keys
const [OWNER, ALICE, RELAYER] = SEPOLIA ? [0, 1, 2].map(() => privateKeyToAccount(DEMO_KEY!)) : ANVIL.slice(0, 3).map((k) => privateKeyToAccount(k));
const RECEIVER = privateKeyToAccount(SEPOLIA ? generatePrivateKey() : ANVIL[3]);
const RECEIVER_PQ = privateKeyToAccount(SEPOLIA ? generatePrivateKey() : ANVIL_PQ_RECEIVER);
const INBOX = SEPOLIA ? OWNER.address : getAddress("0x00000000000000000000000000000000000c0ffe");
const UNIT = SEPOLIA ? 10n ** 15n : 10n ** 18n; // 0.001 ETH on Sepolia, 1 ETH on anvil

const pub = createPublicClient({ chain: CHAIN, transport: http(RPC) });
const wallet = (acct: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ account: acct, chain: CHAIN, transport: http(RPC) });
const txLinks: string[] = [];
const link = (label: string, hash: Hex) => { if (EXPLORER) { txLinks.push(`${label}: ${EXPLORER}/tx/${hash}`); console.log(`  ${txLinks.at(-1)}`); } };
const step = (s: string, x = "") => console.log(`* ${s}${x ? ": " + x : ""}`);
const art = (p: string) => JSON.parse(readFileSync(p, "utf8"));
// gas: estimated with a 25% margin unless given (Sepolia runs EIP-8037 state gas, so fixed limits from anvil are too low)
async function send(acct: ReturnType<typeof privateKeyToAccount>, to: Hex | undefined, data: Hex, value = 0n, gas?: bigint, gasPrice?: bigint) {
  gas ??= ((await pub.estimateGas({ account: acct.address, to, data, value } as never)) * 125n) / 100n;
  const hash = await wallet(acct).sendTransaction({ to, data, value, gas, ...(gasPrice ? { gasPrice } : {}) } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`reverted: ${hash}`);
  link(`tx ${txLinks.length + 1}`, hash);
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
// deterministic secrets on anvil; on a public testnet they get a fresh random salt so nobody can recompute them
const SALT = SEPOLIA ? `-${randomBytes(32).toString("hex")}` : "";
const h = (s: string) => BigInt(keccak256(new TextEncoder().encode(s + SALT))) % FIELD;

// 0. contracts
const chainId = BigInt(await pub.getChainId());
if (chainId !== (SEPOLIA ? 11155111n : 31337n)) throw new Error(`refusing chain id ${chainId}`);
let canonicalCode = "stub";
if (SEPOLIA) {
  for (const a of [ANNOUNCER, REGISTRY]) if (((await pub.getCode({ address: a as Hex })) ?? "0x") === "0x") throw new Error(`no code at ${a}`);
  canonicalCode = "canonical Sepolia deployments";
  const need = 40n * 10n ** 15n;
  const bal = await pub.getBalance({ address: OWNER.address });
  if (bal < need) throw new Error(`demo address ${OWNER.address} has ${bal} wei, fund it with at least ${need} wei of Sepolia ETH`);
} else {
  try {
    const read = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_READ_RPC) });
    const codes = await Promise.all([ANNOUNCER, REGISTRY].map((a) => read.getCode({ address: a as Hex })));
    if (codes.some((c) => !c || c === "0x")) throw new Error("empty");
    for (const [i, a] of [ANNOUNCER, REGISTRY].entries()) await pub.request({ method: "anvil_setCode" as never, params: [a, codes[i]] as never });
    canonicalCode = "runtime code copied from the canonical Sepolia deployments";
  } catch {
    await pub.request({ method: "anvil_setCode" as never, params: [ANNOUNCER, art(`${STUBS_OUT}/Announcer.json`).deployedBytecode.object] as never });
    await pub.request({ method: "anvil_setCode" as never, params: [REGISTRY, art(`${STUBS_OUT}/Registry.json`).deployedBytecode.object] as never });
  }
}
const fromBlock = await pub.getBlockNumber();
const demoStart = SEPOLIA ? await pub.getBalance({ address: OWNER.address }) : 0n;
const SWEEPER = getAddress((await send(OWNER, undefined, art(`${SDK_OUT}/PermitSweeper.sol/PermitSweeper.json`).bytecode.object)).contractAddress!);
mkdirSync(`${CONTRACTS}/deployments`, { recursive: true });
// the key goes to forge through the environment, never on the command line
const DEPLOY_OUT = SEPOLIA ? "stealth-sepolia.json" : "stealth-e2e.json";
execFileSync("forge", ["script", "test/e2e/StealthLocal.s.sol:StealthLocal", "--rpc-url", RPC, "--broadcast", "--slow"], {
  cwd: CONTRACTS, stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, ANNOUNCER, DEPLOYER_KEY: SEPOLIA ? DEMO_KEY! : ANVIL[0], DEPLOY_OUT, FOUNDRY_REMAPPINGS: "lean-imt/=../../node_modules/@zk-kit/leanimtsol/" },
});
const D = art(`${CONTRACTS}/deployments/${DEPLOY_OUT}`);
const TOKEN = getAddress(D.token);
const ENTRYPOINT = getAddress(D.entrypoint), STEALTH_RELAYER = getAddress(D.stealthRelayer);
step("contracts", `Entrypoint ${ENTRYPOINT}, ETH pool ${D.ethPool}, token pool ${D.tokenPool}, StealthRelayer ${STEALTH_RELAYER}, token ${TOKEN}, PermitSweeper ${SWEEPER}, Announcer ${ANNOUNCER}, ERC-6538 ${REGISTRY} (${canonicalCode})`);

// 1. receivers register their meta-addresses on ERC-6538 from their public accounts
const keys = generateStealthKeys(); // scheme 1 (secp256k1)
const pqKeys = deriveKeys(new Uint8Array(randomBytes(32))); // ERC-8441 scheme 3: 1250 byte meta-address from a 32 byte master
const reg1 = encodeRegisterKeys(keys.metaAddress) as Hex, reg3 = encodeRegisterKeys3(pqKeys.metaAddress, 3);
if (SEPOLIA) {
  // fresh receivers get exactly enough for their registerKeys (2x the estimate at the current max fee)
  const { maxFeePerGas } = await pub.estimateFeesPerGas();
  for (const [r, data] of [[RECEIVER, reg1], [RECEIVER_PQ, reg3]] as const) {
    const g = await pub.estimateGas({ account: r.address, to: REGISTRY as Hex, data });
    await send(OWNER, r.address, "0x", ((g * 125n) / 100n) * maxFeePerGas * 2n);
  }
}
await send(RECEIVER, REGISTRY as Hex, reg1);
step("receiver registered (scheme 1)", `${RECEIVER.address} -> st:eth:${keys.metaAddress.slice(0, 18)}...`);
const rReg3 = await send(RECEIVER_PQ, REGISTRY as Hex, reg3);
step("receiver registered (scheme 3, ERC-8441)", `${RECEIVER_PQ.address}, ${pqKeys.metaAddress.length} byte meta-address, registerKeys gas ${rReg3.gasUsed}`);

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
const cEth = await realDeposit(getAddress(D.ethPool), BigInt(D.ethScope), 10n * UNIT, "eth");
const cPq = await realDeposit(getAddress(D.ethPool), BigInt(D.ethScope), 5n * UNIT, "pq");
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
step("deposits", `${10n * UNIT} + ${5n * UNIT} wei ETH and 1000 USD Test into the pools as Poseidon commitments, local state trees match on-chain roots, ASP root over the three labels set`);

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

type Target = { stealthAddress: string; schemeId: bigint; ephemeralPubKey: Hex; metadata: Hex };
async function buildWithdrawal(commitment: ReturnType<typeof getCommitment>, asset: Hex, pool: Hex, scope: bigint, withdrawn: bigint, tag: string) {
  const t = prepareStealthTarget({ metaAddress: meta!, amount: amountAfterFee(withdrawn, FEE_BPS), token: asset === NATIVE_ASSET ? "ETH" : asset });
  const target = { stealthAddress: t.stealthAddress, schemeId: 1n, ephemeralPubKey: t.ephemeralPublicKey as Hex, metadata: t.metadata as Hex };
  return { t, ...(await proveTarget(target, commitment, asset, pool, scope, withdrawn, tag)) };
}

async function proveTarget(target: Target, commitment: ReturnType<typeof getCommitment>, asset: Hex, pool: Hex, scope: bigint, withdrawn: bigint, tag: string) {
  const data = encodeStealthWithdrawalData({
    recipient: getAddress(target.stealthAddress), feeRecipient: RELAYER.address, relayFeeBPS: FEE_BPS,
    announcement: { schemeId: target.schemeId, ephemeralPubKey: target.ephemeralPubKey, metadata: target.metadata },
  });
  const { proof, ms } = await realProof(commitment, pool, data, scope, withdrawn, tag);
  const stateRoot = await pub.readContract({ address: pool, abi: poolAbi, functionName: "currentRoot" });
  const aspRoot = await pub.readContract({ address: ENTRYPOINT, abi: ep, functionName: "latestRoot" });
  if (proof.pubSignals[3] !== stateRoot || proof.pubSignals[5] !== aspRoot) throw new Error("roots");
  step(`real proof (${tag})`, `snarkjs Groth16 in ${ms} ms, verified off-chain, context = hash of the stealth withdrawal`);
  // relayer-side check from src/stealth.ts (what validateWithdrawal runs)
  const problem = stealthDataProblem(decodeStealthWithdrawalData(data)!, { asset: getAddress(asset), withdrawnValue: withdrawn });
  if (problem) throw new Error("relayer would reject: " + problem);
  return { withdrawal: { processooor: ENTRYPOINT, data }, proof, commitment, tag, ms };
}

// 4A. ETH, one tx: relayer calls StealthRelayer.relayAndAnnounce
const wEth = 2n * UNIT;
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
stateLeaves[getAddress(D.ethPool)].push(A.proof.pubSignals[0]); // the change commitment joins the state tree
const AnnouncementEvent = parseAbi(["event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)"]);
const annA = parseEventLogs({ abi: AnnouncementEvent, logs: rA.logs });
step("relayed + announced in 1 tx", `gas ${rA.gasUsed} (incl. on-chain Groth16 verify), ${annA.length} announcement, stealth ETH ${await pub.getBalance({ address: A.t.stealthAddress as Hex })}, nullifier spent ${await pub.readContract({ address: getAddress(D.ethPool), abi: poolAbi, functionName: "nullifierHashes", args: [A.proof.pubSignals[1]] })}`);

// 4B. ERC-20, two txs (relayer fallback without the periphery): Entrypoint.relay, then Announcer.announce
const wTok = 250n * 10n ** 18n;
const B = await buildWithdrawal(cTok, TOKEN, getAddress(D.tokenPool), BigInt(D.tokenScope), wTok, "tok");
step("wallet (ERC-20)", `one-time address ${B.t.stealthAddress}`);
const rB1 = await send(RELAYER, ENTRYPOINT, encodeFunctionData({ abi: ep, functionName: "relay", args: [B.withdrawal, B.proof, BigInt(D.tokenScope)] }));
stateLeaves[getAddress(D.tokenPool)].push(B.proof.pubSignals[0]);
const sB = decodeStealthWithdrawalData(B.withdrawal.data)!;
const rB2 = await send(RELAYER, ANNOUNCER as Hex, encodeFunctionData({ abi: Erc5564AnnouncerAbi, functionName: "announce", args: [sB.announcement.schemeId, sB.recipient, sB.announcement.ephemeralPubKey, sB.announcement.metadata] }));
step("relayed then announced (2 txs)", `gas ${rB1.gasUsed} + ${rB2.gasUsed}, stealth USD ${await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [B.t.stealthAddress as Hex] })}, stealth ETH ${await pub.getBalance({ address: B.t.stealthAddress as Hex })}`);

// 4C. ETH to an ERC-8441 scheme 3 receiver (ML-KEM-768 + secp256k1), one tx through relayAndAnnounce.
// The wallet reads the 1250 byte hybrid meta-address from ERC-6538 (schemeId 3) and derives the one-time address
// with erc8441-ts; the 1121 byte epk || ct goes into the announcement that the proof binds.
const metaRaw = await ethCall({ to: REGISTRY, data: encodeStealthMetaAddressOf(RECEIVER_PQ.address, 3) });
if (!decodeStealthMetaAddressResult(metaRaw)) throw new Error("scheme 3 meta-address not registered");
const [pqMetaHex] = decodeAbiParameters([{ type: "bytes" }], metaRaw as Hex);
if (pqMetaHex !== toHex(pqKeys.metaAddress)) throw new Error("scheme 3 registry lookup");
const wPq = 2n * UNIT;
const g3 = generateStealthAddress(hexToBytes(pqMetaHex));
const pqTarget: Target = {
  stealthAddress: g3.stealthAddress, schemeId: 3n, ephemeralPubKey: toHex(g3.ephemeralPubKey),
  metadata: buildStealthMetadata(toHex(g3.viewTag, { size: 1 }), NATIVE_ASSET, amountAfterFee(wPq, FEE_BPS)),
};
const C = await proveTarget(pqTarget, cPq, NATIVE_ASSET, getAddress(D.ethPool), BigInt(D.ethScope), wPq, "pq");
step("wallet (ETH, scheme 3)", `one-time address ${g3.stealthAddress}, ephemeral key ${g3.ephemeralPubKey.length} bytes, withdrawal data ${size(C.withdrawal.data)} bytes, all bound into the proof context`);
// flip one byte of the ML-KEM ciphertext: the receiver would decapsulate garbage, so the proof must not accept it
const ctAt = C.withdrawal.data.indexOf(pqTarget.ephemeralPubKey.slice(2));
if (ctAt < 0) throw new Error("ephemeral key not found in withdrawal data");
const ctByte = ctAt + 2 * 600; // byte 600 of epk || ct is inside the ML-KEM ciphertext
const flipped = (parseInt(C.withdrawal.data.slice(ctByte, ctByte + 2), 16) ^ 0xff).toString(16).padStart(2, "0");
const tamperedC = { ...C.withdrawal, data: (C.withdrawal.data.slice(0, ctByte) + flipped + C.withdrawal.data.slice(ctByte + 2)) as Hex };
const rejected3 = await sendExpectRevert(RELAYER, STEALTH_RELAYER, encodeFunctionData({ abi: StealthRelayerAbi, functionName: "relayAndAnnounce", args: [tamperedC, C.proof, BigInt(D.ethScope)] }));
step("relayer flips one ML-KEM ciphertext byte", rejected3 ? "reverted (context mismatch)" : "NOT REVERTED");
if (!rejected3) throw new Error("ciphertext tamper accepted");
const rC = await send(RELAYER, STEALTH_RELAYER, encodeFunctionData({ abi: StealthRelayerAbi, functionName: "relayAndAnnounce", args: [C.withdrawal, C.proof, BigInt(D.ethScope)] }));
stateLeaves[getAddress(D.ethPool)].push(C.proof.pubSignals[0]);
const annC = parseEventLogs({ abi: AnnouncementEvent, logs: rC.logs });
if (annC.length !== 1 || annC[0].args.schemeId !== 3n || getAddress(annC[0].args.stealthAddress) !== getAddress(g3.stealthAddress)) throw new Error("scheme 3 announcement");
step("relayed + announced in 1 tx (scheme 3)", `gas ${rC.gasUsed} (incl. on-chain Groth16 verify and the 1121 byte announcement), stealth ETH ${await pub.getBalance({ address: g3.stealthAddress })}`);

// 5. receivers scan the Announcer with their view keys and recover the one-time keys
const f = announcementLogFilter({ fromBlock: Number(fromBlock) });
const logs = (await pub.request({ method: "eth_getLogs", params: [f as never] })) as unknown as { topics: string[]; data: string }[];
const hits = scanAnnouncements(logs as never, keys);
step("receiver scan (scheme 1)", `${logs.length} announcements, ${hits.length} are mine: ${hits.map((x) => `${x.token} ${x.amount}`).join(", ")}`);
// scheme 3 receiver: erc8441-ts scanner from the 96 byte tracking key, one ECDH + one ML-KEM decapsulation per scheme 3 log
const scanner3 = bindScanner(pqKeys.trackingKey, decodeStealthMetaAddressResult(metaRaw)!);
const anns3 = logs.map((l) => decodeAnnouncementLog(l)).filter((a) => a !== null);
const t3 = Date.now();
const hits3 = scanAnnouncements3(scanner3, anns3);
const scanMs = Date.now() - t3;
if (hits3.length !== 1 || getAddress(hits3[0].stealthAddress) !== getAddress(g3.stealthAddress)) throw new Error("scheme 3 scan");
const ann3 = anns3.find((a) => getAddress(a.stealthAddress) === getAddress(hits3[0].stealthAddress))!;
const amount3 = BigInt(toHex(ann3.metadata.slice(25, 57)));
if (amount3 !== amountAfterFee(wPq, FEE_BPS)) throw new Error("scheme 3 metadata amount");
const sk3 = privateKeyToAccount(toHex(spendKey(pqKeys.masterKey, hits3[0])));
if (sk3.address !== getAddress(g3.stealthAddress)) throw new Error("scheme 3 key mismatch");
// a scheme 1 receiver never matches the scheme 3 announcement and vice versa
if (hits.some((x) => getAddress(x.stealthAddress) === getAddress(g3.stealthAddress))) throw new Error("cross-scheme match");
step("receiver scan (scheme 3, ERC-8441)", `${anns3.filter((a) => a.schemeId === 3n).length} scheme 3 announcements, 1 is mine (ETH ${amount3}), found in ${scanMs} ms, one-time key recovered and checked against the address`);
if (hits.length !== 2) throw new Error("scan");
const hEth = hits.find((x) => x.token === "ETH")!, hTok = hits.find((x) => x.token !== "ETH")!;
for (const x of hits) if (privateKeyToAccount(x.stealthPrivateKey as Hex).address !== getAddress(x.stealthAddress)) throw new Error("key mismatch");

// 6A. ETH: the one-time address holds ETH, so it pays its own gas to move out
const sk = privateKeyToAccount(hEth.stealthPrivateKey as Hex);
const balEth = await pub.getBalance({ address: sk.address });
const gasPrice = (await pub.getGasPrice()) * 2n; // 2x margin so a base fee bump cannot strand the sweep
await send(sk, INBOX, "0x", balEth - 21_000n * gasPrice, 21_000n, gasPrice);
step("ETH moved out by the one-time key", `inbox ETH ${await pub.getBalance({ address: INBOX })}`);
const bal3 = await pub.getBalance({ address: sk3.address });
const gasPrice3 = (await pub.getGasPrice()) * 2n;
const rOut3 = await send(sk3, INBOX, "0x", bal3 - 21_000n * gasPrice3, 21_000n, gasPrice3);
step("ETH moved out by the scheme 3 one-time key", `tx ${rOut3.transactionHash}, left at stealth ${await pub.getBalance({ address: sk3.address })}`);

// 6B. ERC-20: 0 ETH at the one-time address; ERC-2612 permit sweep, relayer submits and takes a fee in the token
const nonce = await pub.readContract({ address: TOKEN, abi: erc20, functionName: "nonces", args: [hTok.stealthAddress as Hex] });
const value = BigInt(hTok.amount!);
const sw = buildPermitSweep({
  stealthPrivateKey: hTok.stealthPrivateKey, sweeper: SWEEPER, chainId, token: { name: "USD Test", address: TOKEN },
  permitNonce: nonce, to: INBOX, value, fee: 10n ** 18n, feeRecipient: RELAYER.address, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
});
const rS = await send(RELAYER, sw.tx.to as Hex, sw.tx.data as Hex);
step("permit sweep (0 ETH at stealth)", `gas ${rS.gasUsed} paid by relayer, inbox USD ${await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [INBOX] })}, left at stealth ${await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [hTok.stealthAddress as Hex] })}`);

if (SEPOLIA) step("demo key spent", `${demoStart - (await pub.getBalance({ address: OWNER.address }))} wei (incl. ${15n * UNIT} wei deposited, of which the change stays in the pool)`);
if (txLinks.length) { console.log("* Sepolia transactions:"); for (const l of txLinks) console.log(`  ${l}`); }
console.log("E2E OK");
process.exit(0); // snarkjs keeps its bn128 worker threads alive
