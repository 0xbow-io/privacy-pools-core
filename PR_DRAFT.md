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

- Forge, `test/unit/periphery/StealthRelayer.t.sol`, 9/9 pass, against the real `Entrypoint` (ERC1967 proxy), `PrivacyPoolSimple` and `PrivacyPoolComplex`: ETH and ERC-20 stealth withdrawals relayed and announced, `Entrypoint.relay` accepting the layout directly, announcement tampering reverts with `ContextMismatch`, plain `RelayData` rejected by the periphery, key length and metadata checks, longer keys for other schemes, fuzzed prefix equality with `abi.encode(RelayData)`.
- Full non-fork forge suite: 114 pass, 5 fail. The same 5 fail on clean `main` with forge 1.9.0 (fuzz counterexamples at precompile `0x0E` and an OutOfGas case in `test_nativeAssetTransferToEntrypointFails`), unrelated to this change. Integration tests that fork mainnet were not run.
- Relayer vitest: 22 pass (9 new in `test/unit/stealth.spec.ts`), 4 skipped as before. `tsc --noEmit` and eslint clean on the touched files.
- Anvil e2e `e2e-stealth/run.ts` (output in `e2e-stealth/e2e_output.txt`), `E2E OK`:
  1. receiver registers a scheme 1 meta-address on ERC-6538
  2. deposits of ETH and an ERC-2612 token, ASP root posted
  3. wallet resolves the meta-address from the receiver's 0x address and derives one-time addresses
  4. ETH: relayer calls `relayAndAnnounce` (1 tx, 296,749 gas); a swapped ephemeral key reverts
  5. ERC-20: `Entrypoint.relay` then `announce` (290,995 + 30,163 gas), the relayer fallback path
  6. receiver scans the Announcer with its view key, finds both, recovers both one-time keys
  7. ETH moved out by the one-time key; the ERC-20 one-time address has 0 ETH and is swept by ERC-2612 permit, with the relayer paying gas for a token fee

## Honest limits

- **ZK proof stubbed.** The e2e and the forge tests use an accept-all Groth16 verifier (`test/helper/AcceptAllVerifier.sol`, test only) and hand-built public signals. Nothing in the circuit changes (context is already a public input), but a real proof through `packages/circuits` has not been run yet.
- **The relayer cannot verify the stealth address.** Checking that `recipient` really derives from the receiver's meta-address needs the receiver's view key. The relayer only checks that the announcement is well formed and matches the asset and amount. A wrong derivation is the wallet's bug and loses funds, same as typing a wrong address today.
- **Atomicity.** With the periphery, relay and announce are one tx. Without it (or if someone front-runs the proof straight into `Entrypoint.relay`), funds land first and the announcement is a second tx. The announcement fields are public in the calldata, so anyone (relayer, wallet, receiver) can re-announce later.
- **What stealth hides and what it does not.** It hides the link from the withdrawal to the receiver's known address. The amount, time, pool and the one-time address stay public. Withdrawing exact deposit amounts or moving the funds straight to a known wallet still links them.
- **Getting funds out of the one-time address.** ETH withdrawals pay their own gas. ERC-20 withdrawals land at an address with 0 ETH: the existing `extraGas` option funds it, or the receiver uses an ERC-2612 permit sweep (shown) or EIP-7702. Tokens without permit need `extraGas` or 7702.
- **Exact amount.** The quote metadata uses the quoted `amount`. If the proof withdraws a different value, the relayer rejects it and the wallet must quote again.
- **Front end and ASP UX** not touched. Scheme 1 only in the e2e; the periphery already accepts other scheme ids (for example the ERC-8441 ML-KEM-768 + secp256k1 hybrid) but none is tested here.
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
