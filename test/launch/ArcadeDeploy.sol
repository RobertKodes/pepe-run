// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";

/// @dev Deploys with `owner` (the calling test contract) and configures roles in the same call frame.
function deployArcade(RunVerifier v, address owner, address adm, address sc, address rp, IArcadeToken t)
    returns (RunArcade x)
{
    x = new RunArcade(v, owner, t);
    x.configureRoles(adm, sc, rp);
}
