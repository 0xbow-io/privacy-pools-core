// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from '@oz/interfaces/IERC20.sol';
import {ERC1967Proxy} from '@oz/proxy/ERC1967/ERC1967Proxy.sol';
import {ERC20} from '@oz/token/ERC20/ERC20.sol';

import {Entrypoint} from 'contracts/Entrypoint.sol';
import {StealthRelayer} from 'contracts/StealthRelayer.sol';
import {PrivacyPoolComplex} from 'contracts/implementations/PrivacyPoolComplex.sol';
import {PrivacyPoolSimple} from 'contracts/implementations/PrivacyPoolSimple.sol';
import {Constants} from 'contracts/lib/Constants.sol';
import {ProofLib} from 'contracts/lib/ProofLib.sol';
import {CommitmentVerifier} from 'contracts/verifiers/CommitmentVerifier.sol';
import {WithdrawalVerifier} from 'contracts/verifiers/WithdrawalVerifier.sol';
import {IEntrypoint} from 'interfaces/IEntrypoint.sol';
import {IPrivacyPool} from 'interfaces/IPrivacyPool.sol';
import {IState} from 'interfaces/IState.sol';
import {IStealthRelayer} from 'interfaces/IStealthRelayer.sol';
import {IERC5564Announcer} from 'interfaces/external/IERC5564Announcer.sol';

import {InternalLeanIMT, LeanIMTData} from 'lean-imt/InternalLeanIMT.sol';
import {ERC5564Announcer} from 'test/helper/ERC5564Announcer.sol';
import {IntegrationUtils} from 'test/integration/Utils.sol';

contract RealProofToken is ERC20 {
  constructor() ERC20('Mock USD', 'mUSD') {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }
}

/**
 * @notice Stealth withdrawals with REAL Groth16 proofs.
 * @dev No stubs: the production `WithdrawalVerifier` / `CommitmentVerifier` (generated from the withdraw circuit's
 *      final trusted setup keys), the real `Entrypoint` behind an ERC1967 proxy and the real pools. Proofs are made
 *      with snarkjs through the 0xbow core SDK npm package (`withdraw.wasm` + `withdraw.zkey`) by
 *      `test/helper/WithdrawalProofGenerator.mjs`, with the Merkle proofs from `MerkleProofGenerator.mjs`.
 *      The proof's public `context` is `keccak256(abi.encode(withdrawal, SCOPE)) % p` where `withdrawal.data` is the
 *      stealth layout `abi.encode(RelayData, StealthAnnouncement)`, so the one-time recipient, the ephemeral key and
 *      the metadata are all bound into the SNARK. No fork needed. Run with `--ffi`.
 */
contract IntegrationStealthRealProof is IntegrationUtils {
  using InternalLeanIMT for LeanIMTData;

  event Announcement(
    uint256 indexed schemeId,
    address indexed stealthAddress,
    address indexed caller,
    bytes ephemeralPubKey,
    bytes metadata
  );

  // ERC-5564 worked example from @ephmoney/stealth-receive (demo keys, never funded on a real network)
  address internal constant _STEALTH = 0xF236126F35184De906A7Cdeb00432a682F8352F4;
  bytes internal constant _EPH_PUB = hex'0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555d';
  bytes1 internal constant _VIEW_TAG = 0xc1;

  uint256 internal constant _VETTING_FEE_BPS = 100;
  uint256 internal constant _RELAY_FEE_BPS = 100;
  uint256 internal constant _MAX_RELAY_FEE_BPS = 500;
  string internal constant _CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

  address internal _owner = makeAddr('OWNER');
  address internal _postman = makeAddr('POSTMAN');
  address internal _relayer = makeAddr('RELAYER');
  address internal _feeRecipient = makeAddr('FEE');
  address internal _alice = makeAddr('ALICE');

  Entrypoint internal _entrypoint;
  PrivacyPoolSimple internal _ethPool;
  PrivacyPoolComplex internal _tokenPool;
  RealProofToken internal _token;
  ERC5564Announcer internal _announcer;
  StealthRelayer internal _stealthRelayer;
  WithdrawalVerifier internal _withdrawalVerifier;

  function setUp() public {
    _withdrawalVerifier = new WithdrawalVerifier();
    CommitmentVerifier _commitmentVerifier = new CommitmentVerifier();
    address _impl = address(new Entrypoint());
    _entrypoint =
      Entrypoint(payable(address(new ERC1967Proxy(_impl, abi.encodeCall(Entrypoint.initialize, (_owner, _postman))))));
    _ethPool = new PrivacyPoolSimple(address(_entrypoint), address(_withdrawalVerifier), address(_commitmentVerifier));
    _token = new RealProofToken();
    _tokenPool = new PrivacyPoolComplex(
      address(_entrypoint), address(_withdrawalVerifier), address(_commitmentVerifier), address(_token)
    );

    vm.startPrank(_owner);
    _entrypoint.registerPool(IERC20(Constants.NATIVE_ASSET), _ethPool, 1, _VETTING_FEE_BPS, _MAX_RELAY_FEE_BPS);
    _entrypoint.registerPool(IERC20(address(_token)), _tokenPool, 1, _VETTING_FEE_BPS, _MAX_RELAY_FEE_BPS);
    vm.stopPrank();

    _announcer = new ERC5564Announcer();
    _stealthRelayer = new StealthRelayer(IEntrypoint(address(_entrypoint)), IERC5564Announcer(address(_announcer)));

    vm.deal(_alice, 100 ether);
    _token.mint(_alice, 1_000_000e18);
  }

  /*///////////////////////////////////////////////////////////////
                              HELPERS
  //////////////////////////////////////////////////////////////*/

  function _metadata(address _asset, uint256 _amount) internal pure returns (bytes memory) {
    bytes4 _sel = _asset == Constants.NATIVE_ASSET ? bytes4(0xeeeeeeee) : bytes4(0xa9059cbb);
    return abi.encodePacked(_VIEW_TAG, _sel, _asset, _amount);
  }

  function _stealthData(address _asset, uint256 _withdrawn) internal view returns (bytes memory) {
    return abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({
        schemeId: 1, ephemeralPubKey: _EPH_PUB, metadata: _metadata(_asset, _deductFee(_withdrawn, _RELAY_FEE_BPS))
      })
    );
  }

  /// @dev Real deposit through the Entrypoint, mirrored into shadow state and ASP trees; ASP root posted on-chain
  function _deposit(bool _native, uint256 _amount, string memory _seed) internal returns (Commitment memory _c) {
    IPrivacyPool _pool = _native ? IPrivacyPool(address(_ethPool)) : IPrivacyPool(address(_tokenPool));
    _c.asset = _native ? IERC20(Constants.NATIVE_ASSET) : IERC20(address(_token));
    _c.nullifier = _genSecretBySeed(string.concat(_seed, '-nullifier'));
    _c.secret = _genSecretBySeed(string.concat(_seed, '-secret'));
    _c.label = uint256(keccak256(abi.encodePacked(_pool.SCOPE(), _pool.nonce() + 1))) % Constants.SNARK_SCALAR_FIELD;
    _c.value = _deductFee(_amount, _VETTING_FEE_BPS);
    _c.precommitment = _hashPrecommitment(_c.nullifier, _c.secret);
    _c.hash = _hashCommitment(_c.value, _c.label, _c.precommitment);

    vm.startPrank(_alice);
    uint256 _onchain;
    if (_native) {
      _onchain = _entrypoint.deposit{value: _amount}(_c.precommitment);
    } else {
      _token.approve(address(_entrypoint), _amount);
      _onchain = _entrypoint.deposit(IERC20(address(_token)), _amount, _c.precommitment);
    }
    vm.stopPrank();
    assertEq(_onchain, _c.hash, 'commitment hash matches the circuit hash');

    _insertIntoShadowMerkleTree(_c.hash);
    _insertIntoShadowASPMerkleTree(_c.label);
    assertEq(_pool.currentRoot(), _shadowMerkleTree._root(), 'shadow state tree matches the pool');

    vm.prank(_postman);
    _entrypoint.updateRoot(_shadowASPMerkleTree._root(), _CID);
  }

  /// @dev Real Groth16 proof (snarkjs via the 0xbow SDK) for `_withdrawal` against the current trees
  function _realProof(
    IPrivacyPool _pool,
    IPrivacyPool.Withdrawal memory _w,
    Commitment memory _c,
    uint256 _withdrawn,
    string memory _seed
  ) internal returns (ProofLib.WithdrawProof memory _p) {
    uint256 _context =
      uint256(keccak256(abi.encode(_w, _pool.SCOPE()))) % Constants.SNARK_SCALAR_FIELD;
    _p = _generateWithdrawalProof(
      WithdrawalProofParams({
        existingCommitment: _c.hash,
        withdrawnValue: _withdrawn,
        context: _context,
        label: _c.label,
        existingValue: _c.value,
        existingNullifier: _c.nullifier,
        existingSecret: _c.secret,
        newNullifier: _genSecretBySeed(string.concat(_seed, '-new-nullifier')),
        newSecret: _genSecretBySeed(string.concat(_seed, '-new-secret'))
      })
    );
    // The public signals come out of the circuit, not from this test
    assertEq(_p.pubSignals[2], _withdrawn, 'withdrawnValue signal');
    assertEq(_p.pubSignals[3], _pool.currentRoot(), 'state root signal');
    assertEq(_p.pubSignals[5], _entrypoint.latestRoot(), 'ASP root signal');
    assertEq(_p.pubSignals[7], _context, 'context signal = hash of the stealth withdrawal');
    assertEq(_p.pubSignals[1], _hashNullifier(_c.nullifier), 'nullifier hash signal');
    assertTrue(
      _withdrawalVerifier.verifyProof(_p.pA, _p.pB, _p.pC, _p.pubSignals), 'production verifier accepts the proof'
    );
  }

  /*///////////////////////////////////////////////////////////////
                               TESTS
  //////////////////////////////////////////////////////////////*/

  function test_RealProof_NativeStealthWithdrawalViaStealthRelayer() public {
    Commitment memory _c = _deposit(true, 10 ether, 'eth-1');
    uint256 _withdrawn = 4 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_ethPool, _w, _c, _withdrawn, 'eth-1');
    uint256 _afterFee = _deductFee(_withdrawn, _RELAY_FEE_BPS);
    uint256 _poolBefore = address(_ethPool).balance;

    vm.expectEmit(true, true, true, true, address(_announcer));
    emit Announcement(1, _STEALTH, address(_stealthRelayer), _EPH_PUB, _metadata(Constants.NATIVE_ASSET, _afterFee));

    uint256 _scope = _ethPool.SCOPE();
    vm.prank(_relayer);
    uint256 _gas = gasleft();
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
    emit log_named_uint('relayAndAnnounce gas (real Groth16 verify, ETH)', _gas - gasleft());

    assertEq(_STEALTH.balance, _afterFee, 'one-time address got the withdrawal');
    assertEq(_feeRecipient.balance, _withdrawn - _afterFee, 'fee recipient got the relay fee');
    assertEq(address(_ethPool).balance, _poolBefore - _withdrawn, 'pool paid out');
    assertEq(address(_stealthRelayer).balance, 0, 'periphery holds nothing');
    assertTrue(_ethPool.nullifierHashes(_p.pubSignals[1]), 'nullifier spent');

    // Replaying the same real proof fails on the spent nullifier
    vm.prank(_relayer);
    vm.expectRevert(IState.NullifierAlreadySpent.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
  }

  function test_RealProof_TokenStealthWithdrawalViaStealthRelayer() public {
    Commitment memory _c = _deposit(false, 1000e18, 'tok-1');
    uint256 _withdrawn = 250e18;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(address(_token), _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_tokenPool, _w, _c, _withdrawn, 'tok-1');
    uint256 _afterFee = _deductFee(_withdrawn, _RELAY_FEE_BPS);

    vm.expectEmit(true, true, true, true, address(_announcer));
    emit Announcement(1, _STEALTH, address(_stealthRelayer), _EPH_PUB, _metadata(address(_token), _afterFee));

    uint256 _scope = _tokenPool.SCOPE();
    vm.prank(_relayer);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);

    assertEq(_token.balanceOf(_STEALTH), _afterFee);
    assertEq(_token.balanceOf(_feeRecipient), _withdrawn - _afterFee);
    assertEq(_token.balanceOf(address(_stealthRelayer)), 0);
    assertTrue(_tokenPool.nullifierHashes(_p.pubSignals[1]));
  }

  /// @notice The unchanged core `Entrypoint.relay` accepts a real proof over the stealth layout
  function test_RealProof_EntrypointRelayAcceptsStealthLayout() public {
    Commitment memory _c = _deposit(true, 5 ether, 'eth-2');
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_ethPool, _w, _c, _withdrawn, 'eth-2');

    uint256 _scope = _ethPool.SCOPE();
    vm.prank(_relayer);
    _entrypoint.relay(_w, _p, _scope);
    assertEq(_STEALTH.balance, _deductFee(_withdrawn, _RELAY_FEE_BPS));
  }

  /// @notice Spending the change: a second real proof from the new commitment created by the first withdrawal
  function test_RealProof_TwoStealthWithdrawalsFromOneDeposit() public {
    Commitment memory _c = _deposit(true, 10 ether, 'eth-3');
    uint256 _first = 3 ether;
    IPrivacyPool.Withdrawal memory _w1 =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _first));
    ProofLib.WithdrawProof memory _p1 = _realProof(_ethPool, _w1, _c, _first, 'eth-3a');
    uint256 _scope = _ethPool.SCOPE();
    vm.prank(_relayer);
    _stealthRelayer.relayAndAnnounce(_w1, _p1, _scope);

    // Change commitment, mirrored locally exactly as the circuit computed it
    Commitment memory _change;
    _change.asset = _c.asset;
    _change.label = _c.label;
    _change.value = _c.value - _first;
    _change.nullifier = _genSecretBySeed('eth-3a-new-nullifier');
    _change.secret = _genSecretBySeed('eth-3a-new-secret');
    _change.precommitment = _hashPrecommitment(_change.nullifier, _change.secret);
    _change.hash = _hashCommitment(_change.value, _change.label, _change.precommitment);
    assertEq(_p1.pubSignals[0], _change.hash, 'new commitment signal');
    _insertIntoShadowMerkleTree(_change.hash);

    uint256 _second = 2 ether;
    IPrivacyPool.Withdrawal memory _w2 =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _second));
    ProofLib.WithdrawProof memory _p2 = _realProof(_ethPool, _w2, _change, _second, 'eth-3b');
    vm.prank(_relayer);
    _stealthRelayer.relayAndAnnounce(_w2, _p2, _scope);

    assertEq(_STEALTH.balance, _deductFee(_first, _RELAY_FEE_BPS) + _deductFee(_second, _RELAY_FEE_BPS));
  }

  /// @notice Swapping the ephemeral key (pointing the receiver's scan elsewhere) fails the context check
  function test_RealProof_RevertWhen_AnnouncementSwapped() public {
    Commitment memory _c = _deposit(true, 5 ether, 'eth-4');
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_ethPool, _w, _c, _withdrawn, 'eth-4');

    _w.data = abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({
        schemeId: 1,
        ephemeralPubKey: hex'0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555e',
        metadata: _metadata(Constants.NATIVE_ASSET, _deductFee(_withdrawn, _RELAY_FEE_BPS))
      })
    );
    uint256 _scope = _ethPool.SCOPE();
    vm.prank(_relayer);
    vm.expectRevert(IPrivacyPool.ContextMismatch.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
  }

  /**
   * @notice The binding is enforced by the SNARK, not just by the context check: if an attacker swaps the
   *         one-time recipient AND rewrites the public `context` signal to match, the real verifier rejects it.
   *         (With the old accept-all stub this would have paid the attacker.)
   */
  function test_RealProof_RevertWhen_RecipientSwappedAndContextForged() public {
    Commitment memory _c = _deposit(true, 5 ether, 'eth-5');
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_ethPool, _w, _c, _withdrawn, 'eth-5');

    address _thief = makeAddr('THIEF');
    _w.data = abi.encode(
      IEntrypoint.RelayData({recipient: _thief, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({
        schemeId: 1,
        ephemeralPubKey: _EPH_PUB,
        metadata: _metadata(Constants.NATIVE_ASSET, _deductFee(_withdrawn, _RELAY_FEE_BPS))
      })
    );
    uint256 _scope = _ethPool.SCOPE();
    _p.pubSignals[7] = uint256(keccak256(abi.encode(_w, _scope))) % Constants.SNARK_SCALAR_FIELD;

    vm.prank(_relayer);
    vm.expectRevert(IPrivacyPool.InvalidProof.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
    assertEq(_thief.balance, 0);
  }

  /// @notice A real proof with one corrupted point is rejected by the production verifier
  function test_RealProof_RevertWhen_ProofCorrupted() public {
    Commitment memory _c = _deposit(true, 5 ether, 'eth-6');
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_ethPool, _w, _c, _withdrawn, 'eth-6');
    _p.pC = _p.pA; // a valid curve point, but not the proof's C

    uint256 _scope = _ethPool.SCOPE();
    vm.prank(_relayer);
    vm.expectRevert(IPrivacyPool.InvalidProof.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
  }

  /// @notice Raising the withdrawn amount signal (to drain more than proven) is rejected by the verifier
  function test_RealProof_RevertWhen_WithdrawnValueInflated() public {
    Commitment memory _c = _deposit(true, 5 ether, 'eth-7');
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _realProof(_ethPool, _w, _c, _withdrawn, 'eth-7');
    _p.pubSignals[2] = 2 ether;

    uint256 _scope = _ethPool.SCOPE();
    vm.prank(_relayer);
    vm.expectRevert(IPrivacyPool.InvalidProof.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
  }
}
