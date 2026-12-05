// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Script} from 'forge-std/Script.sol';

import {IERC20} from '@oz/interfaces/IERC20.sol';
import {ERC1967Proxy} from '@oz/proxy/ERC1967/ERC1967Proxy.sol';

import {Entrypoint} from 'contracts/Entrypoint.sol';
import {StealthRelayer} from 'contracts/StealthRelayer.sol';
import {PrivacyPoolComplex} from 'contracts/implementations/PrivacyPoolComplex.sol';
import {PrivacyPoolSimple} from 'contracts/implementations/PrivacyPoolSimple.sol';
import {Constants} from 'contracts/lib/Constants.sol';
import {CommitmentVerifier} from 'contracts/verifiers/CommitmentVerifier.sol';
import {WithdrawalVerifier} from 'contracts/verifiers/WithdrawalVerifier.sol';
import {IEntrypoint} from 'interfaces/IEntrypoint.sol';
import {IERC5564Announcer} from 'interfaces/external/IERC5564Announcer.sol';

import {E2EPermitToken} from 'test/helper/E2EPermitToken.sol';

/**
 * @notice TEST INSTANCES ONLY (anvil 31337 or Sepolia 11155111). Deploys the real Entrypoint and pools with the production Groth16 verifiers
 *         (`WithdrawalVerifier`, `CommitmentVerifier`, from the withdraw circuit's final trusted setup keys),
 *         plus the StealthRelayer periphery pointing at the ERC-5564 Announcer address.
 * @dev Run by ../../e2e-stealth/run.ts. Env: ANNOUNCER, DEPLOYER_KEY (passed through the environment, never
 *      on the command line), DEPLOY_OUT (file name under ./deployments). Refuses any other chain id.
 */
contract StealthLocal is Script {
  function run() external {
    require(block.chainid == 31_337 || block.chainid == 11_155_111, 'test chains only');
    address _announcer = vm.envAddress('ANNOUNCER');
    require(_announcer.code.length > 0, 'no announcer code');
    vm.startBroadcast(vm.envUint('DEPLOYER_KEY'));
    (, address _owner,) = vm.readCallers();
    address _token = address(new E2EPermitToken());
    address _withdrawalVerifier = address(new WithdrawalVerifier());
    address _commitmentVerifier = address(new CommitmentVerifier());
    address _impl = address(new Entrypoint());
    Entrypoint _entrypoint =
      Entrypoint(payable(address(new ERC1967Proxy(_impl, abi.encodeCall(Entrypoint.initialize, (_owner, _owner))))));
    PrivacyPoolSimple _ethPool = new PrivacyPoolSimple(address(_entrypoint), _withdrawalVerifier, _commitmentVerifier);
    PrivacyPoolComplex _tokenPool =
      new PrivacyPoolComplex(address(_entrypoint), _withdrawalVerifier, _commitmentVerifier, _token);
    _entrypoint.registerPool(IERC20(Constants.NATIVE_ASSET), _ethPool, 1, 0, 500);
    _entrypoint.registerPool(IERC20(_token), _tokenPool, 1, 0, 500);
    StealthRelayer _stealthRelayer =
      new StealthRelayer(IEntrypoint(address(_entrypoint)), IERC5564Announcer(_announcer));
    vm.stopBroadcast();

    string memory _o = 'e2e';
    vm.serializeUint(_o, 'chainId', block.chainid);
    vm.serializeAddress(_o, 'entrypoint', address(_entrypoint));
    vm.serializeAddress(_o, 'token', _token);
    vm.serializeAddress(_o, 'ethPool', address(_ethPool));
    vm.serializeAddress(_o, 'tokenPool', address(_tokenPool));
    vm.serializeAddress(_o, 'withdrawalVerifier', _withdrawalVerifier);
    vm.serializeUint(_o, 'ethScope', _ethPool.SCOPE());
    vm.serializeUint(_o, 'tokenScope', _tokenPool.SCOPE());
    string memory _json = vm.serializeAddress(_o, 'stealthRelayer', address(_stealthRelayer));
    vm.writeJson(_json, string.concat('./deployments/', vm.envOr('DEPLOY_OUT', string('stealth-e2e.json'))));
  }
}
