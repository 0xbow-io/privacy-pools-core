// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ProofLib} from 'contracts/lib/ProofLib.sol';
import {IEntrypoint} from 'interfaces/IEntrypoint.sol';
import {IPrivacyPool} from 'interfaces/IPrivacyPool.sol';
import {IERC5564Announcer} from 'interfaces/external/IERC5564Announcer.sol';

/**
 * @title IStealthRelayer
 * @notice Periphery that relays a Privacy Pools withdrawal to a one-time ERC-5564 stealth address and
 *         announces it through the ERC-5564 Announcer in the same transaction.
 * @dev Stealth withdrawal data layout: `abi.encode(IEntrypoint.RelayData, StealthAnnouncement)`.
 *      The first 96 bytes are exactly `abi.encode(RelayData)`, so `Entrypoint.relay` decodes it unchanged.
 *      The whole `data` is bound into the proof context, so the announcement cannot be altered by the relayer.
 */
interface IStealthRelayer {
  /**
   * @notice Announcement fields carried after the relay data
   * @param schemeId ERC-5564 scheme id (1 for secp256k1 with view tags)
   * @param ephemeralPubKey The ephemeral public key (33 bytes compressed for scheme 1)
   * @param metadata View tag (1 byte) followed by optional selector, token and amount (ERC-5564 convention)
   */
  struct StealthAnnouncement {
    uint256 schemeId;
    bytes ephemeralPubKey;
    bytes metadata;
  }

  /**
   * @notice Emitted after a stealth withdrawal is relayed and announced
   * @param _relayer The caller
   * @param _stealthAddress The one-time recipient
   * @param _schemeId The ERC-5564 scheme
   * @param _scope The pool scope
   */
  event StealthWithdrawalRelayed(
    address indexed _relayer, address indexed _stealthAddress, uint256 indexed _schemeId, uint256 _scope
  );

  /// @notice Thrown when the withdrawal data has no stealth announcement or it is malformed
  error InvalidStealthAnnouncement();

  /// @notice The Privacy Pools Entrypoint
  function ENTRYPOINT() external view returns (IEntrypoint);

  /// @notice The ERC-5564 Announcer
  function ANNOUNCER() external view returns (IERC5564Announcer);

  /**
   * @notice Relay a withdrawal through the Entrypoint and announce the stealth recipient
   * @param _withdrawal The withdrawal (processooor must be the Entrypoint, data must be the stealth layout)
   * @param _proof The withdrawal proof
   * @param _scope The pool scope
   */
  function relayAndAnnounce(
    IPrivacyPool.Withdrawal calldata _withdrawal,
    ProofLib.WithdrawProof calldata _proof,
    uint256 _scope
  ) external;

  /**
   * @notice Decode stealth withdrawal data (reverts if malformed)
   * @param _data The withdrawal data
   * @return _relayData The relay data the Entrypoint uses
   * @return _announcement The announcement fields
   */
  function decodeStealthData(bytes calldata _data)
    external
    pure
    returns (IEntrypoint.RelayData memory _relayData, StealthAnnouncement memory _announcement);
}
