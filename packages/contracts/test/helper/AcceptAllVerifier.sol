// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/// @notice LOCAL TEST ONLY. Accepts every Groth16 proof so the relay path can run without the circuits.
contract AcceptAllVerifier {
  function verifyProof(
    uint256[2] calldata,
    uint256[2][2] calldata,
    uint256[2] calldata,
    uint256[8] calldata
  ) external pure returns (bool) {
    return true;
  }

  function verifyProof(
    uint256[2] calldata,
    uint256[2][2] calldata,
    uint256[2] calldata,
    uint256[4] calldata
  ) external pure returns (bool) {
    return true;
  }
}
