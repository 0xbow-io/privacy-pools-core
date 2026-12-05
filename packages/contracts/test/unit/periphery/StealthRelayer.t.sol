// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from 'forge-std/Test.sol';

import {IERC20} from '@oz/interfaces/IERC20.sol';
import {ERC1967Proxy} from '@oz/proxy/ERC1967/ERC1967Proxy.sol';
import {ERC20} from '@oz/token/ERC20/ERC20.sol';

import {Entrypoint} from 'contracts/Entrypoint.sol';
import {StealthRelayer} from 'contracts/StealthRelayer.sol';
import {PrivacyPoolComplex} from 'contracts/implementations/PrivacyPoolComplex.sol';
import {PrivacyPoolSimple} from 'contracts/implementations/PrivacyPoolSimple.sol';
import {Constants} from 'contracts/lib/Constants.sol';
import {ProofLib} from 'contracts/lib/ProofLib.sol';
import {IEntrypoint} from 'interfaces/IEntrypoint.sol';
import {IPrivacyPool} from 'interfaces/IPrivacyPool.sol';
import {IStealthRelayer} from 'interfaces/IStealthRelayer.sol';
import {IERC5564Announcer} from 'interfaces/external/IERC5564Announcer.sol';

import {AcceptAllVerifier} from 'test/helper/AcceptAllVerifier.sol';
import {ERC5564Announcer} from 'test/helper/ERC5564Announcer.sol';

contract MockToken is ERC20 {
  constructor() ERC20('Mock USD', 'mUSD') {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }
}

/**
 * @notice Stealth withdrawals through the real Entrypoint and pools.
 * @dev The Groth16 verifier is replaced by AcceptAllVerifier (LOCAL TEST ONLY), so the public signals are
 *      built by hand. Everything else (context binding, roots, nullifiers, fees) is the production code.
 */
contract UnitStealthRelayer is Test {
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

  uint256 internal constant _RELAY_FEE_BPS = 100;
  string internal constant _CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

  address internal _owner = makeAddr('OWNER');
  address internal _postman = makeAddr('POSTMAN');
  address internal _relayer = makeAddr('RELAYER');
  address internal _feeRecipient = makeAddr('FEE');
  address internal _alice = makeAddr('ALICE');

  Entrypoint internal _entrypoint;
  PrivacyPoolSimple internal _ethPool;
  PrivacyPoolComplex internal _tokenPool;
  MockToken internal _token;
  ERC5564Announcer internal _announcer;
  StealthRelayer internal _stealthRelayer;

  uint256 internal _nonce;

  function setUp() public {
    AcceptAllVerifier _verifier = new AcceptAllVerifier();
    address _impl = address(new Entrypoint());
    _entrypoint =
      Entrypoint(payable(address(new ERC1967Proxy(_impl, abi.encodeCall(Entrypoint.initialize, (_owner, _postman))))));
    _ethPool = new PrivacyPoolSimple(address(_entrypoint), address(_verifier), address(_verifier));
    _token = new MockToken();
    _tokenPool = new PrivacyPoolComplex(address(_entrypoint), address(_verifier), address(_verifier), address(_token));

    vm.startPrank(_owner);
    _entrypoint.registerPool(IERC20(Constants.NATIVE_ASSET), _ethPool, 1, 0, 500);
    _entrypoint.registerPool(IERC20(address(_token)), _tokenPool, 1, 0, 500);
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
    uint256 _afterFee = _withdrawn - (_withdrawn * _RELAY_FEE_BPS) / 10_000;
    return abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({
        schemeId: 1, ephemeralPubKey: _EPH_PUB, metadata: _metadata(_asset, _afterFee)
      })
    );
  }

  function _deposit(bool _native, uint256 _value) internal returns (IPrivacyPool _pool) {
    _nonce++;
    vm.startPrank(_alice);
    if (_native) {
      _entrypoint.deposit{value: _value}(uint256(keccak256(abi.encode('pre', _nonce))) % Constants.SNARK_SCALAR_FIELD);
      _pool = _ethPool;
    } else {
      _token.approve(address(_entrypoint), _value);
      _entrypoint.deposit(
        IERC20(address(_token)), _value, uint256(keccak256(abi.encode('pre', _nonce))) % Constants.SNARK_SCALAR_FIELD
      );
      _pool = _tokenPool;
    }
    vm.stopPrank();
    vm.prank(_postman);
    _entrypoint.updateRoot(uint256(keccak256(abi.encode('asp', _nonce))) % Constants.SNARK_SCALAR_FIELD, _CID);
  }

  function _proof(
    IPrivacyPool _pool,
    IPrivacyPool.Withdrawal memory _w,
    uint256 _withdrawn
  ) internal view returns (ProofLib.WithdrawProof memory _p) {
    _p.pubSignals[0] = uint256(keccak256(abi.encode('new', _nonce))) % Constants.SNARK_SCALAR_FIELD;
    _p.pubSignals[1] = uint256(keccak256(abi.encode('nullifier', _nonce))) % Constants.SNARK_SCALAR_FIELD;
    _p.pubSignals[2] = _withdrawn;
    _p.pubSignals[3] = _pool.currentRoot();
    _p.pubSignals[4] = 1;
    _p.pubSignals[5] = _entrypoint.latestRoot();
    _p.pubSignals[6] = 1;
    _p.pubSignals[7] = uint256(keccak256(abi.encode(_w, _pool.SCOPE()))) % Constants.SNARK_SCALAR_FIELD;
  }

  /*///////////////////////////////////////////////////////////////
                               TESTS
  //////////////////////////////////////////////////////////////*/

  function test_NativeStealthWithdrawalIsRelayedAndAnnounced() public {
    IPrivacyPool _pool = _deposit(true, 10 ether);
    uint256 _withdrawn = 5 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _proof(_pool, _w, _withdrawn);
    uint256 _afterFee = _withdrawn - (_withdrawn * _RELAY_FEE_BPS) / 10_000;

    vm.expectEmit(true, true, true, true, address(_announcer));
    emit Announcement(1, _STEALTH, address(_stealthRelayer), _EPH_PUB, _metadata(Constants.NATIVE_ASSET, _afterFee));

    vm.prank(_relayer);
    _stealthRelayer.relayAndAnnounce(_w, _p, _pool.SCOPE());

    assertEq(_STEALTH.balance, _afterFee, 'stealth address got the withdrawal');
    assertEq(_feeRecipient.balance, _withdrawn - _afterFee, 'fee recipient got the fee');
    assertEq(address(_stealthRelayer).balance, 0, 'periphery holds nothing');
  }

  function test_TokenStealthWithdrawalIsRelayedAndAnnounced() public {
    IPrivacyPool _pool = _deposit(false, 1000e18);
    uint256 _withdrawn = 250e18;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(address(_token), _withdrawn));
    ProofLib.WithdrawProof memory _p = _proof(_pool, _w, _withdrawn);
    uint256 _afterFee = _withdrawn - (_withdrawn * _RELAY_FEE_BPS) / 10_000;

    vm.expectEmit(true, true, true, true, address(_announcer));
    emit Announcement(1, _STEALTH, address(_stealthRelayer), _EPH_PUB, _metadata(address(_token), _afterFee));

    vm.prank(_relayer);
    _stealthRelayer.relayAndAnnounce(_w, _p, _pool.SCOPE());

    assertEq(_token.balanceOf(_STEALTH), _afterFee);
    assertEq(_token.balanceOf(_feeRecipient), _withdrawn - _afterFee);
    assertEq(_token.balanceOf(address(_stealthRelayer)), 0);
  }

  /// @notice The core Entrypoint accepts the stealth layout unchanged (no core contract change needed)
  function test_EntrypointRelayAcceptsStealthLayoutDirectly() public {
    IPrivacyPool _pool = _deposit(true, 10 ether);
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _proof(_pool, _w, _withdrawn);

    vm.prank(_relayer);
    _entrypoint.relay(_w, _p, _pool.SCOPE());
    assertEq(_STEALTH.balance, _withdrawn - (_withdrawn * _RELAY_FEE_BPS) / 10_000);

    // The announcement is still public in calldata, so anyone can announce it afterwards
    (IEntrypoint.RelayData memory _d, IStealthRelayer.StealthAnnouncement memory _a) =
      _stealthRelayer.decodeStealthData(_w.data);
    vm.expectEmit(true, true, true, true, address(_announcer));
    emit Announcement(1, _STEALTH, _relayer, _EPH_PUB, _a.metadata);
    vm.prank(_relayer);
    _announcer.announce(_a.schemeId, _d.recipient, _a.ephemeralPubKey, _a.metadata);
  }

  /// @notice A relayer cannot swap the announcement: it is bound into the proof context
  function test_RevertWhen_RelayerTampersWithAnnouncement() public {
    IPrivacyPool _pool = _deposit(true, 10 ether);
    uint256 _withdrawn = 1 ether;
    IPrivacyPool.Withdrawal memory _w =
      IPrivacyPool.Withdrawal(address(_entrypoint), _stealthData(Constants.NATIVE_ASSET, _withdrawn));
    ProofLib.WithdrawProof memory _p = _proof(_pool, _w, _withdrawn);

    bytes memory _otherPub = hex'0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555e';
    _w.data = abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({schemeId: 1, ephemeralPubKey: _otherPub, metadata: hex'c1'})
    );

    uint256 _scope = _pool.SCOPE();
    vm.prank(_relayer);
    vm.expectRevert(IPrivacyPool.ContextMismatch.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
  }

  function test_RevertWhen_PlainRelayData() public {
    IPrivacyPool _pool = _deposit(true, 10 ether);
    IPrivacyPool.Withdrawal memory _w = IPrivacyPool.Withdrawal(
      address(_entrypoint),
      abi.encode(IEntrypoint.RelayData({recipient: _alice, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}))
    );
    ProofLib.WithdrawProof memory _p = _proof(_pool, _w, 1 ether);
    uint256 _scope = _pool.SCOPE();
    vm.expectRevert(IStealthRelayer.InvalidStealthAnnouncement.selector);
    _stealthRelayer.relayAndAnnounce(_w, _p, _scope);
  }

  function test_RevertWhen_Scheme1KeyIsNot33Bytes() public {
    bytes memory _data = abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({schemeId: 1, ephemeralPubKey: hex'0102', metadata: hex'c1'})
    );
    vm.expectRevert(IStealthRelayer.InvalidStealthAnnouncement.selector);
    _stealthRelayer.decodeStealthData(_data);
  }

  function test_RevertWhen_EmptyMetadata() public {
    bytes memory _data = abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({schemeId: 1, ephemeralPubKey: _EPH_PUB, metadata: ''})
    );
    vm.expectRevert(IStealthRelayer.InvalidStealthAnnouncement.selector);
    _stealthRelayer.decodeStealthData(_data);
  }

  /// @notice Other schemes (for example a post-quantum hybrid) may use longer keys
  function test_OtherSchemeAllowsLongerKey() public view {
    bytes memory _key = new bytes(1121);
    _key[0] = 0x01;
    bytes memory _data = abi.encode(
      IEntrypoint.RelayData({recipient: _STEALTH, feeRecipient: _feeRecipient, relayFeeBPS: _RELAY_FEE_BPS}),
      IStealthRelayer.StealthAnnouncement({schemeId: 3, ephemeralPubKey: _key, metadata: hex'c1'})
    );
    (, IStealthRelayer.StealthAnnouncement memory _a) = _stealthRelayer.decodeStealthData(_data);
    assertEq(_a.ephemeralPubKey.length, 1121);
  }

  /// @notice The stealth layout starts with exactly abi.encode(RelayData)
  function testFuzz_PrefixIsPlainRelayData(address _recipient, address _fee, uint256 _bps) public view {
    vm.assume(_recipient != address(0));
    IEntrypoint.RelayData memory _rd = IEntrypoint.RelayData(_recipient, _fee, _bps);
    bytes memory _data =
      abi.encode(_rd, IStealthRelayer.StealthAnnouncement({schemeId: 1, ephemeralPubKey: _EPH_PUB, metadata: hex'c1'}));
    bytes memory _plain = abi.encode(_rd);
    for (uint256 i; i < _plain.length; i++) {
      assertEq(_data[i], _plain[i]);
    }
    IEntrypoint.RelayData memory _back = abi.decode(_data, (IEntrypoint.RelayData));
    assertEq(_back.recipient, _recipient);
    (IEntrypoint.RelayData memory _viaPeriphery,) = _stealthRelayer.decodeStealthData(_data);
    assertEq(_viaPeriphery.relayFeeBPS, _bps);
  }
}
