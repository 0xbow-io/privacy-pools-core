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
- `validateWithdrawal` rejects stealth data that does not decode, a bad scheme 1 key, or metadata whose selector, token or amount does not match the pool asset and `withdrawnValue` after fees.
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

## Tests

- **Real ZK proofs, forge** `test/integration/StealthRealProof.t.sol` (`IntegrationStealthRealProof`, no fork, `--ffi`), 8/8 pass. No stubs: the production `WithdrawalVerifier` and `CommitmentVerifier` (all 32 vkey constants of `WithdrawalVerifier.sol` match `packages/circuits/trusted-setup/final-keys/withdraw.vkey`), the real `Entrypoint` behind an ERC1967 proxy, `PrivacyPoolSimple` and `PrivacyPoolComplex`. Deposits are real Poseidon commitments mirrored into LeanIMT state and ASP trees (local roots asserted equal to the on-chain roots); proofs come from snarkjs through `@0xbow/privacy-pools-core-sdk` (`withdraw.wasm` + `withdraw.zkey`, byte-identical to `final-keys/withdraw.zkey`) using the existing `test/helper/WithdrawalProofGenerator.mjs` and `MerkleProofGenerator.mjs`. The public `context` signal out of the circuit equals `keccak256(abi.encode(withdrawal, SCOPE)) % p` over the stealth layout.
  1. ETH stealth withdrawal through `StealthRelayer.relayAndAnnounce`: one-time address and fee recipient paid, announcement emitted, nullifier spent, replay of the same proof reverts `NullifierAlreadySpent`. 573,825 gas for the call including the on-chain Groth16 verification.
  2. ERC-20 stealth withdrawal through `relayAndAnnounce`.
  3. Unchanged `Entrypoint.relay` accepts a real proof over the stealth layout.
  4. Two stealth withdrawals from one deposit: the second real proof spends the change commitment created by the first (new commitment signal checked against a local Poseidon hash).
  5. Swapping the ephemeral key reverts `ContextMismatch`.
  6. Swapping the one-time recipient **and** rewriting the public context signal to match reverts `InvalidProof`. This is the case the accept-all stub could not cover: the binding of recipient, ephemeral key and metadata is enforced by the SNARK, not only by the context equality check.
  7. A corrupted proof point (valid curve point, wrong C) reverts `InvalidProof`.
  8. Inflating the `withdrawnValue` signal reverts `InvalidProof`.
- Forge, `test/unit/periphery/StealthRelayer.t.sol`, 9/9 pass (fast unit tests that keep the accept-all verifier for layout and decoding cases), against the real `Entrypoint` (ERC1967 proxy), `PrivacyPoolSimple` and `PrivacyPoolComplex`: ETH and ERC-20 stealth withdrawals relayed and announced, `Entrypoint.relay` accepting the layout directly, announcement tampering reverts with `ContextMismatch`, plain `RelayData` rejected by the periphery, key length and metadata checks, longer keys for other schemes, fuzzed prefix equality with `abi.encode(RelayData)`.
- Full non-fork forge suite: 122 pass (114 before plus the 8 real proof tests), 5 fail. The same 5 fail on clean `main` with forge 1.9.0 (fuzz counterexamples at precompile `0x0E` and an OutOfGas case in `test_nativeAssetTransferToEntrypointFails`), unrelated to this change. Integration tests that fork mainnet were not run.
- Relayer vitest: 22 pass (9 new in `test/unit/stealth.spec.ts`), 4 skipped as before. `tsc --noEmit` and eslint clean on the touched files.
- Anvil e2e `e2e-stealth/run.ts` (output in `e2e-stealth/e2e_output.txt`), `E2E OK`, now with real proofs end to end: `test/e2e/StealthLocal.s.sol` deploys the production verifiers, the wallet side builds Poseidon commitments, LeanIMT state and ASP trees and a real withdraw proof with the SDK (about 1.5 to 4 s per proof on one machine), verifies it off-chain with `verifyWithdrawal`, and checks that the SDK's own `calculateContext` gives the same context for the stealth layout.
  1. receiver registers a scheme 1 meta-address on ERC-6538
  2. deposits of ETH and an ERC-2612 token as real commitments, ASP root over both labels posted
  3. wallet resolves the meta-address from the receiver's 0x address and derives one-time addresses
  4. ETH: relayer calls `relayAndAnnounce` (1 tx, 534,665 gas including the Groth16 verify); a swapped ephemeral key reverts; a swapped recipient with a forged context signal is rejected by the verifier
  5. ERC-20: `Entrypoint.relay` then `announce` (528,935 + 30,163 gas), the relayer fallback path
  6. receiver scans the Announcer with its view key, finds both, recovers both one-time keys
  7. ETH moved out by the one-time key; the ERC-20 one-time address has 0 ETH and is swept by ERC-2612 permit, with the relayer paying gas for a token fee

## Honest limits

- **Real proofs, local chains only.** The real proof tests run in forge and on anvil with the production verifiers and the ceremony keys. They were not run on a public testnet: the 0xbow Sepolia deployment is Privacy Pools v2 (PoolVault, Keystore, different circuits), not the v1 core contracts in this repo, and a v1 withdrawal there would also need the 0xbow ASP to approve the deposit label. The 9 fast unit tests in `test/unit/periphery` still use the test-only `AcceptAllVerifier` for layout and decoding cases.
- **Relation to Privacy Pools v2.** v2's `PrivacyPoolRelay.relayAndAnnounce` already does stealth withdrawals there and enforces only `announcement.stealthAddress == recipient`. This PR is for v1 core and binds the whole announcement (recipient, scheme, ephemeral key, metadata) into the proof context, so a relayer cannot announce a wrong ephemeral key either.
- **The relayer cannot verify the stealth address.** Checking that `recipient` really derives from the receiver's meta-address needs the receiver's view key. The relayer only checks that the announcement is well formed and matches the asset and amount. A wrong derivation is the wallet's bug and loses funds, same as typing a wrong address today.
- **Atomicity.** With the periphery, relay and announce are one tx. Without it (or if someone front-runs the proof straight into `Entrypoint.relay`), funds land first and the announcement is a second tx. The announcement fields are public in the calldata, so anyone (relayer, wallet, receiver) can re-announce later.
- **What stealth hides and what it does not.** It hides the link from the withdrawal to the receiver's known address. The amount, time, pool and the one-time address stay public. Withdrawing exact deposit amounts or moving the funds straight to a known wallet still links them.
- **Getting funds out of the one-time address.** ETH withdrawals pay their own gas. ERC-20 withdrawals land at an address with 0 ETH: the existing `extraGas` option funds it, or the receiver uses an ERC-2612 permit sweep (shown) or EIP-7702. Tokens without permit need `extraGas` or 7702.
- **Exact amount.** The quote metadata uses the quoted `amount`. If the proof withdraws a different value, the relayer rejects it and the wallet must quote again.
- **Front end and ASP UX** not touched. Scheme 1 only in the e2e; the periphery already accepts other scheme ids (for example the ERC-8441 ML-KEM-768 + secp256k1 hybrid) but none is tested here.
- **Running the real proof tests.** `cd packages/contracts && forge test --ffi --match-contract IntegrationStealthRealProof` (needs `node` and the workspace `node_modules`). Anvil: `anvil --port 8571 &` then `npx tsx e2e-stealth/run.ts`.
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
packages/contracts/test/helper/{AcceptAllVerifier,ERC5564Announcer,E2EPermitToken}.sol   (test only)
packages/contracts/test/e2e/StealthLocal.s.sol                                           (anvil only)
packages/relayer/src/stealth.ts
packages/relayer/src/{config,handlers/relayer/quote,interfaces,providers/web3.provider,schemes,services/privacyPoolRelayer.service}.ts
packages/relayer/test/unit/stealth.spec.ts
e2e-stealth/{run.ts,package.json,e2e_output.txt}
```

Sirius
