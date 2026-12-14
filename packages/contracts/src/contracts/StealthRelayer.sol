// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ReentrancyGuard} from '@oz/utils/ReentrancyGuard.sol';
import {ProofLib} from 'contracts/lib/ProofLib.sol';
import {IEntrypoint} from 'interfaces/IEntrypoint.sol';
import {IPrivacyPool} from 'interfaces/IPrivacyPool.sol';
import {IStealthRelayer} from 'interfaces/IStealthRelayer.sol';
import {IERC5564Announcer} from 'interfaces/external/IERC5564Announcer.sol';

/**
 * @title StealthRelayer
 * @notice Stateless periphery: relays a withdrawal to a one-time ERC-5564 address and announces it atomically.
 * @dev No core contract change. The Entrypoint still checks the proof, the processooor and the fee; this
 *      contract never holds funds (the Entrypoint pays the recipient and the fee recipient directly).
 *      Anyone can call it. If someone relays the same proof straight through the Entrypoint instead, the
 *      announcement fields are still public in the calldata and anyone can announce them afterwards.
 */
contract StealthRelayer is IStealthRelayer, ReentrancyGuard {
  /// @notice ERC-5564 scheme id for secp256k1 with view tags
  uint256 internal constant _SCHEME_SECP256K1 = 1;

  /// @inheritdoc IStealthRelayer
  IEntrypoint public immutable ENTRYPOINT;

  /// @inheritdoc IStealthRelayer
  IERC5564Announcer public immutable ANNOUNCER;

  constructor(IEntrypoint _entrypoint, IERC5564Announcer _announcer) {
    ENTRYPOINT = _entrypoint;
    ANNOUNCER = _announcer;
  }

  /// @inheritdoc IStealthRelayer
  function relayAndAnnounce(
    IPrivacyPool.Withdrawal calldata _withdrawal,
    ProofLib.WithdrawProof calldata _proof,
    uint256 _scope
  ) external nonReentrant {
    (IEntrypoint.RelayData memory _data, StealthAnnouncement memory _ann) = decodeStealthData(_withdrawal.data);

    ENTRYPOINT.relay(_withdrawal, _proof, _scope);

    ANNOUNCER.announce(_ann.schemeId, _data.recipient, _ann.ephemeralPubKey, _ann.metadata);

    emit StealthWithdrawalRelayed(msg.sender, _data.recipient, _ann.schemeId, _scope);
  }

  /// @inheritdoc IStealthRelayer
  function decodeStealthData(bytes calldata _data)
    public
    pure
    returns (IEntrypoint.RelayData memory _relayData, StealthAnnouncement memory _announcement)
  {
    // 96 bytes relay data + 32 bytes offset + at least the 3 head words of the announcement
    if (_data.length < 224) revert InvalidStealthAnnouncement();
    (_relayData, _announcement) = abi.decode(_data, (IEntrypoint.RelayData, StealthAnnouncement));
    if (_relayData.recipient == address(0)) revert InvalidStealthAnnouncement();
    if (_announcement.schemeId == 0 || _announcement.metadata.length == 0) revert InvalidStealthAnnouncement();
    if (_announcement.ephemeralPubKey.length == 0) revert InvalidStealthAnnouncement();
    if (_announcement.schemeId == _SCHEME_SECP256K1 && _announcement.ephemeralPubKey.length != 33) {
      revert InvalidStealthAnnouncement();
    }
  }
}
