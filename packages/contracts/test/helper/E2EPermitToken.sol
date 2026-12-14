// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ERC20} from '@oz/token/ERC20/ERC20.sol';
import {ERC20Permit} from '@oz/token/ERC20/extensions/ERC20Permit.sol';

/// @notice LOCAL TEST ONLY. ERC-20 with ERC-2612 permit and open mint, for the stealth e2e.
contract E2EPermitToken is ERC20Permit {
  constructor() ERC20('USD Test', 'USDT0') ERC20Permit('USD Test') {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }
}
