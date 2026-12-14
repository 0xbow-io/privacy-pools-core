// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/**
 * @title IERC5564Announcer
 * @notice Minimal interface of the canonical ERC-5564 Announcer singleton
 * @dev Canonical deployment (CREATE2, same address on every chain it is on): 0x55649E01B5Df198D18D95b5cc5051630cfD45564
 */
interface IERC5564Announcer {
  /**
   * @notice Emitted when something is sent to a stealth address
   * @param schemeId The stealth address scheme (1 is secp256k1 with view tags)
   * @param stealthAddress The one-time stealth address
   * @param caller The account that called `announce`
   * @param ephemeralPubKey The ephemeral public key the receiver needs to find the payment
   * @param metadata View tag (first byte) followed by optional transfer details
   */
  event Announcement(
    uint256 indexed schemeId,
    address indexed stealthAddress,
    address indexed caller,
    bytes ephemeralPubKey,
    bytes metadata
  );

  /**
   * @notice Announce a payment to a stealth address
   * @param _schemeId The stealth address scheme
   * @param _stealthAddress The one-time stealth address
   * @param _ephemeralPubKey The ephemeral public key
   * @param _metadata View tag followed by optional transfer details
   */
  function announce(
    uint256 _schemeId,
    address _stealthAddress,
    bytes memory _ephemeralPubKey,
    bytes memory _metadata
  ) external;
}
