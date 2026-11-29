// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PhysicsV2 as P} from "../../src/replay/PhysicsV2.sol";
import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {ILiveInputLedger} from "../../src/replay/LiveInputs.sol";

/// @dev EXPERIMENT ONLY. Models the logic a RunArcade would need to host to close F-01/F-02/F-03:
///      seed capture (blockhash of entryBlock+2), on-chain opening of the committed secret,
///      and a genesis-anchored, permissionless physics/2 replay cursor. It never feeds production ranking.
abstract contract ReplayLogic {
    error NotCaptured();
    error AlreadyCaptured();
    error TooEarly();
    error BlockhashUnavailable();
    error BadOpening();
    error NotOpened();
    error AlreadyOpened();
    error TerminalNotProven();

    mapping(uint256 => bytes32) public seedBlockHash;
    mapping(uint256 => bytes32) public cursor; // commitment of the last authenticated state
    mapping(uint256 => uint32) public provenMetres; // 0 until finish
    mapping(uint256 => bool) public finished;
    event Advanced(uint256 indexed entryId, uint32 tick, bytes32 commitment);
    event Finished(uint256 indexed entryId, uint32 metres, uint8 reason);

    function _entry(uint256 id) internal view virtual returns (ILiveInputLedger.Entry memory);
    function _verifier() internal view virtual returns (RunVerifier);

    /// @notice Permissionless: record blockhash(entryBlock + 2); only possible in the 256-block blockhash window.
    function capture(uint256 id) external {
        if (seedBlockHash[id] != bytes32(0)) revert AlreadyCaptured();
        ILiveInputLedger.Entry memory e = _entry(id);
        uint256 target = uint256(e.entryBlock) + 2;
        if (block.number <= target) revert TooEarly();
        bytes32 h = blockhash(target);
        if (h == bytes32(0)) revert BlockhashUnavailable();
        seedBlockHash[id] = h;
    }

    /// @notice Whoever holds the secret opens it. Genesis cursor is then fixed for everyone.
    function open(uint256 id, uint256 nonce, bytes32 secret) external {
        bytes32 h = seedBlockHash[id];
        if (h == bytes32(0)) revert NotCaptured();
        if (cursor[id] != bytes32(0)) revert AlreadyOpened();
        ILiveInputLedger.Entry memory e = _entry(id);
        RunVerifier v = _verifier();
        if (v.seedCommitment(e.wallet, nonce, secret) != e.seedCommitment) revert BadOpening();
        cursor[id] = P.commitment(P.genesis(v.deriveSeed(id, secret, h), e.royal));
    }

    /// @notice Permissionless: any account supplies the authenticated prior state and the next masks.
    function advanceChunk(uint256 id, P.State memory prior, bytes calldata masks) external {
        bytes32 c = cursor[id];
        if (c == bytes32(0)) revert NotOpened();
        P.State memory next = P.advance(prior, c, masks);
        bytes32 nc = P.commitment(next);
        cursor[id] = nc;
        emit Advanced(id, next.tick, nc);
    }

    function finish(uint256 id, P.State memory s, P.TerminalReason reason) external {
        bytes32 c = cursor[id];
        if (c == bytes32(0)) revert NotOpened();
        if (P.commitment(s) != c) revert P.UnauthenticatedState();
        P.checkTerminal(s, reason);
        finished[id] = true;
        provenMetres[id] = P.wholeMetres(s);
        emit Finished(id, provenMetres[id], uint8(reason));
    }
}

/// @dev Stand-alone host for gas measurement against an arbitrary ledger. No constructor or immutables,
///      so tests can etch it at the fixed address the generated seed assumes.
contract ReplayHost is ReplayLogic {
    ILiveInputLedger public ledger;
    RunVerifier public verifier;

    function init(ILiveInputLedger l, RunVerifier v) external {
        require(address(ledger) == address(0), "init");
        ledger = l;
        verifier = v;
    }

    function _entry(uint256 id) internal view override returns (ILiveInputLedger.Entry memory) {
        return ledger.entryOf(id);
    }

    function _verifier() internal view override returns (RunVerifier) {
        return verifier;
    }
}

/// @dev Real RunArcade plus the replay logic: measures code size of "embedded in the existing arcade".
///      Score recording is not wired (the ledger's week storage is private); that glue is extrapolated.
contract ArcadePlusReplay is RunArcade, ReplayLogic {
    constructor(RunVerifier v, address o, address token) RunArcade(v, o, IArcadeToken(token)) {}

    function _entry(uint256 id) internal view override returns (ILiveInputLedger.Entry memory) {
        RunArcade.Entry memory e = this.entryOf(id);
        return ILiveInputLedger.Entry(e.wallet, e.epoch, e.royal, e.scored, e.entryBlock, e.skin, e.seedCommitment, e.rulesHash);
    }

    function _verifier() internal view override returns (RunVerifier) {
        return VERIFIER;
    }
}

/// @dev Real RunVerifier plus a stateless physics step: "embedded in the existing verifier" placement.
contract VerifierPlusPhysics is RunVerifier {
    function advance(P.State memory prior, bytes32 expected, bytes calldata masks)
        external
        pure
        returns (P.State memory)
    {
        return P.advance(prior, expected, masks);
    }

    function checkTerminal(P.State memory s, P.TerminalReason r) external pure {
        P.checkTerminal(s, r);
    }
}

/// @dev Off-chain calculator: what a submitter computes locally to build the next chunk's prior state.
contract ReplayCalc {
    function advance(P.State memory prior, bytes32 expected, bytes calldata masks)
        external
        pure
        returns (P.State memory)
    {
        return P.advance(prior, expected, masks);
    }

    function commitment(P.State memory s) external pure returns (bytes32) {
        return P.commitment(s);
    }
}
