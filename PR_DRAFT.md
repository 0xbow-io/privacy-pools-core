# Stealth withdrawals: withdraw to a one-time ERC-5564 address, announced through the ERC-5564 Announcer

Draft for 0xbow-io/privacy-pools-core. Built and tested locally only (branch `feat/stealth-withdrawals`, local commit, nothing pushed).

## Why

A Privacy Pools withdrawal breaks the link between deposit and withdrawal, but the recipient is still a plain address. If that address is the receiver's known wallet, the withdrawal lands on an identity. Today the user has to make a fresh address by hand and remember its key.

With ERC-5564 / ERC-6538 the wallet can type the receiver's normal 0x address (or `st:eth:` meta-address), look up the meta-address on the ERC-6538 registry, and withdraw to a one-time address only the receiver can find and spend. The receiver discovers it by scanning the canonical Announcer with a view key, like any other stealth payment. No new registry, no new indexer.

## What changes

No change to `Entrypoint`, `PrivacyPool` or the circuits.

### 1. Data layout (the key idea)

Stealth withdrawal data is

```
abi.encode(IEntrypoint.RelayData, StealthAnnouncement{ uint256 schemeId; bytes ephemeralPubKey; bytes metadata })
```

`RelayData` is a static tuple, so the first 96 bytes are exactly `abi.encode(RelayData)`. `Entrypoint.relay` does `abi.decode(_withdrawal.data, (RelayData))`, which ignores trailing bytes, so the existing contract pays `recipient` (the one-time address) and the fee recipient as it does today. The relayer's `decodeWithdrawalData` (viem) also reads it unchanged.

Because `context = keccak256(abi.encode(withdrawal, SCOPE)) % p` covers the whole `data`, the announcement is bound into the proof. A relayer cannot swap the ephemeral key or the metadata (tested: it reverts with `ContextMismatch`).

### 2. `StealthRelayer` periphery (new, optional, stateless)

`packages/contracts/src/contracts/StealthRelayer.sol`

- `relayAndAnnounce(withdrawal, proof, scope)`: decodes the stealth layout, calls `Entrypoint.relay`, then `IERC5564Announcer.announce(schemeId, recipient, ephemeralPubKey, metadata)` in the same tx.
- `decodeStealthData(bytes)`: checks the layout (non-zero recipient and scheme, non-empty metadata, 33 byte key for scheme 1; other schemes such as a post-quantum hybrid may use longer keys).
- Holds no funds, no owner, no storage. The Entrypoint pays recipient and fee recipient directly.
- Same pattern as `BatchRelayer`: a periphery in front of the existing contracts.

### 3. Relayer (`packages/relayer`)

- `src/stealth.ts`: encode/decode of the layout, ERC-5564 metadata builder (view tag, `0xeeeeeeee` or `0xa9059cbb`, token, amount), and `stealthDataProblem` for off-chain checks.
- `POST /relayer/quote` accepts an optional `stealth: { ephemeralPubKey, viewTag, schemeId? }` together with `recipient` (the one-time address). The relayer builds the metadata with the amount after its fee and signs the stealth `withdrawalData` in the fee commitment as usual.
- `validateWithdrawal` rejects stealth data that does not decode, a bad scheme 1 key (33 byte compressed point), a bad ERC-8441 scheme 3 key (1121 bytes, `epk || ML-KEM-768 ciphertext`, compressed `epk`), or metadata whose selector, token or amount does not match the pool asset and `withdrawnValue` after fees. `/quote` already takes `stealth.schemeId: 3` with the 1121 byte key.
- Broadcast: if `stealth_relayer_address` is set for the chain, one tx through `relayAndAnnounce`. Otherwise `Entrypoint.relay`, then `announce` from the relayer signer after the receipt (response gets `txAnnounce`).
- New optional chain config: `stealth_relayer_address`, `erc5564_announcer_address` (defaults to the canonical `0x55649E01B5Df198D18D95b5cc5051630cfD45564`).

### 4. Wallet side (no change needed in `packages/sdk`)

The wallet derives the one-time address with any ERC-5564 library. The e2e uses `@ephmoney/stealth-receive` 0.3.0 (MIT, zero backend):

```ts
const meta = await resolveMetaAddress(receiver0x, ethCall);                 // ERC-6538 lookup
const t = prepareStealthTarget({ metaAddress: meta, amount, token });       // one-time address + metadata
// quote with { recipient: t.stealthAddress, stealth: { ephemeralPubKey: t.ephemeralPublicKey, viewTag: t.viewTag } }
// then prove against feeCommitment.withdrawalData as today
```

For self-relay without a relayer, the same encoding is in `packages/relayer/src/stealth.ts`; it could move into the SDK in a follow-up.

Post-quantum announcements (ERC-8441 scheme 3, ML-KEM-768 + secp256k1) need no contract change either. The wallet reads the receiver's 1250 byte meta-address from ERC-6538 under `schemeId` 3 and derives the one-time address with any ERC-8441 library. The e2e uses `erc8441-ts` (MIT):

```ts
const meta = decodeStealthMetaAddressResult(await ethCall(REGISTRY, encodeStealthMetaAddressOf(receiver0x, 3)));
const g = generateStealthAddress(metaBytes);                                // one-time address, epk || ct (1121 B), view tag
// quote with { recipient: g.stealthAddress, stealth: { schemeId: 3, ephemeralPubKey: toHex(g.ephemeralPubKey), viewTag } }
// receiver: bindScanner(trackingKey, meta) + scanAnnouncements(...) over the same Announcer logs, then spendKey(masterKey, match)
```

The proof binds all 1121 bytes, so a relayer cannot swap the ML-KEM ciphertext (which would make the receiver's decapsulation miss the payment). Spending from the one-time address is still secp256k1: scheme 3 protects the announcement layer against harvest-now-decrypt-later, not the funds against a quantum attacker.

## Tests

- **Real ZK proofs, forge** `test/integration/StealthRealProof.t.sol` (`IntegrationStealthRealProof`, no fork, `--ffi`), 10/10 pass. No stubs: the production `WithdrawalVerifier` and `CommitmentVerifier` (all 32 vkey constants of `WithdrawalVerifier.sol` match `packages/circuits/trusted-setup/final-keys/withdraw.vkey`), the real `Entrypoint` behind an ERC1967 proxy, `PrivacyPoolSimple` and `PrivacyPoolComplex`. Deposits are real Poseidon commitments mirrored into LeanIMT state and ASP trees (local roots asserted equal to the on-chain roots); proofs come from snarkjs through `@0xbow/privacy-pools-core-sdk` (`withdraw.wasm` + `withdraw.zkey`, byte-identical to `final-keys/withdraw.zkey`) using the existing `test/helper/WithdrawalProofGenerator.mjs` and `MerkleProofGenerator.mjs`. The public `context` signal out of the circuit equals `keccak256(abi.encode(withdrawal, SCOPE)) % p` over the stealth layout.
  1. ETH stealth withdrawal through `StealthRelayer.relayAndAnnounce`: one-time address and fee recipient paid, announcement emitted, nullifier spent, replay of the same proof reverts `NullifierAlreadySpent`. 573,825 gas for the call including the on-chain Groth16 verification.
  2. ERC-20 stealth withdrawal through `relayAndAnnounce`.
  3. Unchanged `Entrypoint.relay` accepts a real proof over the stealth layout.
  4. Two stealth withdrawals from one deposit: the second real proof spends the change commitment created by the first (new commitment signal checked against a local Poseidon hash).
  5. Swapping the ephemeral key reverts `ContextMismatch`.
  6. Swapping the one-time recipient **and** rewriting the public context signal to match reverts `InvalidProof`. This is the case the accept-all stub could not cover: the binding of recipient, ephemeral key and metadata is enforced by the SNARK, not only by the context equality check.
  7. A corrupted proof point (valid curve point, wrong C) reverts `InvalidProof`.
  8. Inflating the `withdrawnValue` signal reverts `InvalidProof`.
  9. ERC-8441 scheme 3 ETH stealth withdrawal through `relayAndAnnounce` with a 1121 byte `epk || ct` (fixed vector from `erc8441-ts`; its scanner finds the address and the recovered key controls it): announcement emitted with the full hybrid key, one-time address and fee recipient paid. about 602,000 gas including the Groth16 verify, moving by a few dozen gas between runs with the zero bytes in the proof (573,825 for scheme 1 in the same test setup).
  10. One flipped byte inside the ML-KEM ciphertext reverts `ContextMismatch`.
- Forge, `test/unit/periphery/StealthRelayer.t.sol`, 9/9 pass (fast unit tests that keep the accept-all verifier for layout and decoding cases), against the real `Entrypoint` (ERC1967 proxy), `PrivacyPoolSimple` and `PrivacyPoolComplex`: ETH and ERC-20 stealth withdrawals relayed and announced, `Entrypoint.relay` accepting the layout directly, announcement tampering reverts with `ContextMismatch`, plain `RelayData` rejected by the periphery, key length and metadata checks, longer keys for other schemes, fuzzed prefix equality with `abi.encode(RelayData)`.
- Full non-fork forge suite: 124 pass (114 before plus the 10 real proof tests), 5 fail. The same 5 fail on clean `main` with forge 1.9.0 (fuzz counterexamples at precompile `0x0E` and an OutOfGas case in `test_nativeAssetTransferToEntrypointFails`), unrelated to this change. The 9 integration suites that fork mainnet need `ETHEREUM_MAINNET_RPC` and were not run.
- Relayer vitest: 23 pass (10 new in `test/unit/stealth.spec.ts`, including the scheme 3 vector and its length and `epk` checks), 4 skipped as before. `tsc --noEmit` and eslint clean on the touched files.
- Anvil e2e `e2e-stealth/run.ts` (output in `e2e-stealth/e2e_output.txt`), `E2E OK`, with real proofs end to end and both scheme 1 and ERC-8441 scheme 3 receivers. The ERC-5564 Announcer and ERC-6538 Registry get the runtime code of the canonical Sepolia deployments (read over RPC; test stubs only if offline). `test/e2e/StealthLocal.s.sol` deploys the production verifiers, the wallet side builds Poseidon commitments, LeanIMT state and ASP trees and a real withdraw proof with the SDK (about 1.5 to 4 s per proof on one machine), verifies it off-chain with `verifyWithdrawal`, and checks that the SDK's own `calculateContext` gives the same context for the stealth layout.
  1. one receiver registers a scheme 1 meta-address, a second one a 1250 byte scheme 3 meta-address (964,737 gas) on ERC-6538
  2. deposits of ETH (two commitments) and an ERC-2612 token as real commitments, ASP root over the three labels posted
  3. wallet resolves the meta-addresses from the receivers' 0x addresses and derives one-time addresses
  4. ETH, scheme 1: relayer calls `relayAndAnnounce` (1 tx, 521,857 gas including the Groth16 verify); a swapped ephemeral key reverts; a swapped recipient with a forged context signal is rejected by the verifier
  5. ERC-20, scheme 1: `Entrypoint.relay` then `announce` (528,923 + 29,157 gas), the relayer fallback path
  6. ETH, scheme 3: `relayAndAnnounce` with a 1504 byte withdrawal data (548,525 gas); one flipped ciphertext byte reverts
  7. the scheme 1 receiver scans the Announcer and finds its 2 payments; the scheme 3 receiver's `erc8441-ts` scanner skips them and finds its 1 payment (about 7 ms for the scan); neither matches the other's; all one-time keys are recovered and checked against their addresses
  8. ETH moved out by both one-time keys; the ERC-20 one-time address has 0 ETH and is swept by ERC-2612 permit, with the relayer paying gas for a token fee
- **Sepolia rules, fork** (`e2e-stealth/e2e_output_sepolia_fork.txt`): the same script with `SEPOLIA=1` against an anvil fork of Sepolia (chain id 11155111, canonical Announcer and Registry, Sepolia's current gas schedule with EIP-8037 state gas). `E2E OK`. Fresh test instance deployed by the script, then: scheme 3 `registerKeys` 4,563,557 gas; `relayAndAnnounce` 1,065,013 gas (scheme 1) and 996,573 (scheme 3, second withdrawal from the pool); `relay` + `announce` 1,064,643 + 35,736; permit sweep 286,450. Most of the jump from anvil is EIP-8037 state gas for new accounts and storage (fresh one-time address, nullifier slot, new leaf), not the proof.
- **Live Sepolia (chain id 11155111), `E2E OK`** (full output with every tx link: `e2e-stealth/e2e_output_sepolia_live.txt`). The script deployed its own v1 test instance (Entrypoint proxy `0xC4c33634A332034d25f23A6Fb74eebd6A790a64A`, ETH pool `0x72C4A3a906066BF711365cE955B6246D539c4a80`, StealthRelayer `0xce58Cbf306604C7879725E148e1DE521D94451E5`, production verifiers) and ran the whole flow against the canonical ERC-5564 Announcer and ERC-6538 Registry. We are owner and ASP postman of that instance, so the label approval is ours. It used a throwaway demo key (gitignored, passed to forge through the environment, never printed, chain id allowlist, random secrets). Real Groth16 proofs, verified off-chain before relaying. Key transactions, all `status 1`:
  - ETH, scheme 1, `relayAndAnnounce` in 1 tx: 1,065,061 gas, [https://sepolia.etherscan.io/tx/0xc3e1ed0a489ce224ca7540c9bc5131d36c05bbbf51b1b477abf475615b35be92](https://sepolia.etherscan.io/tx/0xc3e1ed0a489ce224ca7540c9bc5131d36c05bbbf51b1b477abf475615b35be92)
  - ERC-20, scheme 1, `Entrypoint.relay` 1,064,691 gas: [https://sepolia.etherscan.io/tx/0x1df612e82f3964f7e9b08cf1d4b200a254be26cd746cd8468dfabcf8fcf41b6d](https://sepolia.etherscan.io/tx/0x1df612e82f3964f7e9b08cf1d4b200a254be26cd746cd8468dfabcf8fcf41b6d), then `announce` 35,736 gas: [https://sepolia.etherscan.io/tx/0x26fa874528a5e72b3ea9b9f5694e3c7a81496532bcde9af33369acd90fb1b323](https://sepolia.etherscan.io/tx/0x26fa874528a5e72b3ea9b9f5694e3c7a81496532bcde9af33369acd90fb1b323)
  - ETH, ERC-8441 scheme 3 (1121 byte `epk || ct`), `relayAndAnnounce` in 1 tx: 996,561 gas, [https://sepolia.etherscan.io/tx/0xf0e3f3e163e148fe435979fc25f80a90160fdbf1c8961862137e9a35c2eb764f](https://sepolia.etherscan.io/tx/0xf0e3f3e163e148fe435979fc25f80a90160fdbf1c8961862137e9a35c2eb764f)
  - Scheme 3 receiver spends from its one-time address (21,000 gas): [https://sepolia.etherscan.io/tx/0x99138b8955fc9b1271ee86acaf349aa271cfcb7cac27e634071beada3ce7f3af](https://sepolia.etherscan.io/tx/0x99138b8955fc9b1271ee86acaf349aa271cfcb7cac27e634071beada3ce7f3af)
  - ERC-2612 permit sweep of the ERC-20 from a one-time address with 0 ETH, relayer pays gas: 286,462 gas, [https://sepolia.etherscan.io/tx/0x433f0623a643bb6242c2d63c0a9410edc666593d755bfe983dc53434941b79bf](https://sepolia.etherscan.io/tx/0x433f0623a643bb6242c2d63c0a9410edc666593d755bfe983dc53434941b79bf)
  - Scheme 3 `registerKeys` (1250 bytes): 4,563,557 gas, [https://sepolia.etherscan.io/tx/0xda812480d6cab0a166a21477eabc860d46c1dee29de269d2dc5194a75cf27e6d](https://sepolia.etherscan.io/tx/0xda812480d6cab0a166a21477eabc860d46c1dee29de269d2dc5194a75cf27e6d)
  - Both receivers scanned the Announcer logs: the scheme 1 receiver found its 2 payments, the scheme 3 receiver found its 1 (8 ms) and recovered the one-time keys. The two negative cases (swapped ephemeral key, swapped recipient with a forged context signal, flipped ML-KEM ciphertext byte) were rejected in simulation before the real txs.
  - Total spent from the demo key: about 0.011 ETH, of which 0.015 ETH went into the pool as deposits.

## Honest limits

- **Real proofs on anvil, a Sepolia fork and live Sepolia (our own v1 test instance).** The real proof tests run in forge, on anvil and on an anvil fork of Sepolia with the production verifiers and the ceremony keys. The 0xbow Sepolia deployment is Privacy Pools v2 (PoolVault, Keystore, different circuits), not the v1 core contracts in this repo, and a v1 withdrawal there would also need the 0xbow ASP to approve the deposit label, so the e2e deploys its own v1 test instance instead. The 9 fast unit tests in `test/unit/periphery` still use the test-only `AcceptAllVerifier` for layout and decoding cases.
- **Relation to Privacy Pools v2.** v2's `PrivacyPoolRelay.relayAndAnnounce` already does stealth withdrawals there and enforces only `announcement.stealthAddress == recipient`. This PR is for v1 core and binds the whole announcement (recipient, scheme, ephemeral key, metadata) into the proof context, so a relayer cannot announce a wrong ephemeral key either.
- **The relayer cannot verify the stealth address.** Checking that `recipient` really derives from the receiver's meta-address needs the receiver's view key. The relayer only checks that the announcement is well formed and matches the asset and amount. A wrong derivation is the wallet's bug and loses funds, same as typing a wrong address today.
- **Atomicity.** With the periphery, relay and announce are one tx. Without it (or if someone front-runs the proof straight into `Entrypoint.relay`), funds land first and the announcement is a second tx. The announcement fields are public in the calldata, so anyone (relayer, wallet, receiver) can re-announce later.
- **What stealth hides and what it does not.** It hides the link from the withdrawal to the receiver's known address. The amount, time, pool and the one-time address stay public. Withdrawing exact deposit amounts or moving the funds straight to a known wallet still links them.
- **Getting funds out of the one-time address.** ETH withdrawals pay their own gas. ERC-20 withdrawals land at an address with 0 ETH: the existing `extraGas` option funds it, or the receiver uses an ERC-2612 permit sweep (shown) or EIP-7702. Tokens without permit need `extraGas` or 7702.
- **Exact amount.** The quote metadata uses the quoted `amount`. If the proof withdraws a different value, the relayer rejects it and the wallet must quote again.
- **Front end and ASP UX** not touched. Scheme 1 and ERC-8441 scheme 3 are tested end to end. The periphery stays scheme agnostic on chain (it only pins the 33 byte key for scheme 1); the 1121 byte scheme 3 length is checked by the relayer off chain.
- **Scheme 3 costs.** The 1121 byte announcement makes calldata about 1.1 KB larger than scheme 1, and scanning costs one ECDH plus one ML-KEM-768 decapsulation per scheme 3 log (no cheap view tag prefilter). Spending keys stay secp256k1.
- **Running the real proof tests.** `cd packages/contracts && forge test --ffi --match-contract IntegrationStealthRealProof` (needs `node` and the workspace `node_modules`). Anvil: `anvil --port 8571 &` then `npx tsx e2e-stealth/run.ts`. Sepolia fork: `anvil --port 8572 --fork-url <sepolia rpc> --chain-id 11155111 &`, fund the demo address with `anvil_setBalance`, then `SEPOLIA=1 RPC=http://127.0.0.1:8572 npx tsx e2e-stealth/run.ts`.
- **Local tooling note.** Forge 1.9 resolves `lean-imt/=../../node_modules/@zk-kit/lean-imt.sol` without the trailing slash, so local builds used a `FOUNDRY_REMAPPINGS` override and a symlink. `remappings.txt` is unchanged in this branch.
- Not audited.

## Questions for maintainers

1. Is a periphery the right home, or would you rather emit the announcement from a future `Entrypoint` version (it would remove the second tx in the fallback path)?
2. Should the stealth encoding move into `@0xbow/privacy-pools-core-sdk` so self-relay and the UI share it?
3. Is `extraGas` the preferred way to make ERC-20 stealth withdrawals spendable, or should the UI default to a permit sweep?

## Files

```
packages/contracts/src/contracts/StealthRelayer.sol
packages/contracts/src/interfaces/IStealthRelayer.sol
packages/contracts/src/interfaces/external/IERC5564Announcer.sol
packages/contracts/test/unit/periphery/StealthRelayer.t.sol
packages/contracts/test/integration/StealthRealProof.t.sol
packages/contracts/test/helper/{AcceptAllVerifier,ERC5564Announcer,E2EPermitToken}.sol   (test only)
packages/contracts/test/e2e/StealthLocal.s.sol                                           (anvil and Sepolia test instances only)
packages/relayer/src/stealth.ts
packages/relayer/src/{config,handlers/relayer/quote,interfaces,providers/web3.provider,schemes,services/privacyPoolRelayer.service}.ts
packages/relayer/test/unit/stealth.spec.ts
e2e-stealth/{run.ts,package.json,e2e_output.txt,e2e_output_sepolia_fork.txt,e2e_output_sepolia_live.txt}
```

Sirius
