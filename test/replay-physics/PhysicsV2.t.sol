// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PhysicsV2 as P} from "../../src/replay/PhysicsV2.sol";
import {PhysicsVectors as V} from "./PhysicsVectors.sol";

interface PhysicsTime {
    function warp(uint256 timestamp) external;
}

/// @dev Measures the runtime that an internal library inlines into a caller.
contract PhysicsHarness {
    function advance(P.State memory prior, bytes32 expected, bytes calldata masks)
        external
        pure
        returns (P.State memory)
    {
        return P.advance(prior, expected, masks);
    }

    function terminal(P.State memory state, P.TerminalReason reason) external pure {
        P.checkTerminal(state, reason);
    }
}

contract PhysicsV2Test {
    event log_named_uint(string key, uint256 val);

    PhysicsHarness private immutable harness = new PhysicsHarness();
    PhysicsTime private constant TIME = PhysicsTime(address(uint160(uint256(keccak256("hevm cheat code")))));

    function _replay(
        P.State memory state,
        bytes32 prior,
        bytes calldata masks,
        uint32[] memory ends,
        bytes32[] memory hashes
    ) external view returns (P.State memory) {
        uint32 offset = ends[ends.length - 1] - uint32(masks.length);
        uint32 start = state.tick - offset;
        for (uint256 i; i < ends.length; ++i) {
            uint32 end = ends[i] - offset;
            if (end <= start) continue;
            state = harness.advance(state, prior, masks[start:end]);
            require(state.tick == ends[i], "tick");
            require(P.commitment(state) == hashes[i], "JS checkpoint commitment");
            prior = hashes[i];
            start = end;
        }
        require(start == masks.length, "unused masks");
        return state;
    }

    function _collision(
        function() internal pure returns (bytes memory, uint32[] memory, bytes32[] memory) vector,
        uint32 metres,
        uint8 kind
    ) private view {
        (bytes memory masks, uint32[] memory ends, bytes32[] memory hashes) = vector();
        P.State memory genesis = P.genesis(V.SEED, false);
        P.State memory state = this._replay(genesis, P.commitment(genesis), masks, ends, hashes);
        P.checkTerminal(state, P.TerminalReason.Death);
        require(P.wholeMetres(state) == metres, "distance metres");
        bool hit;
        for (uint256 i; i < state.obstacleCount; ++i) {
            if (state.obstacles[i].id == state.killedBy && state.obstacles[i].kind == kind) hit = true;
        }
        require(hit, "collision kind");
    }

    function testSmall() external view {
        _collision(V.collision0, V.COLLISION0_METRES, 0);
    }

    function testTall() external view {
        _collision(V.collision1, V.COLLISION1_METRES, 1);
    }

    function testWide() external view {
        _collision(V.collision2, V.COLLISION2_METRES, 2);
    }

    function testOverhead() external view {
        _collision(V.collision3, V.COLLISION3_METRES, 3);
    }

    function testPrfFullSeed() external pure {
        require(P.courseBlock(V.SEED, 0) == V.SEED_BLOCK, "PRF");
        require(P.courseBlock(V.SIBLING, 0) == V.SIBLING_BLOCK, "high bits distinguish seeds");
        require(P.courseBlock(V.SEED, 863999) == V.LATE_BLOCK, "counter encoding");
    }

    function testRoyalEntrySnapshotSurvivesEpochBoundary() external {
        (bytes memory masks, uint32[] memory ends, bytes32[] memory hashes) = V.royal();
        uint256 boundary = 331_200 + 7 days;
        TIME.warp(boundary - 1);
        P.State memory state = P.genesis(V.SEED, block.timestamp < boundary);
        bytes32 prior = P.commitment(state);
        P.State memory first = harness.advance(state, prior, new bytes(ends[0]));
        require(P.commitment(first) == hashes[0], "prior to expiry");
        TIME.warp(boundary);
        P.State memory royal = this._replay(first, hashes[0], masks, ends, hashes);
        require(royal.royal && royal.savedAtTick == ends[2], "revive");
        require(royal.killedBy == 2, "single life");
        require(P.wholeMetres(royal) == V.ROYAL_METRES, "royal metres");

        P.State memory expired = P.genesis(V.SEED, block.timestamp < boundary);
        _reject(
            abi.encodeCall(harness.advance, (expired, prior, hex"00")),
            abi.encodeWithSelector(P.UnauthenticatedState.selector)
        );
        (masks, ends, hashes) = V.collision0();
        P.State memory normal = this._replay(expired, P.commitment(expired), masks, ends, hashes);
        require(normal.tick == royal.savedAtTick && normal.savedAtTick == 0, "expired entry comparison");
        require(normal.killedBy == 1, "expired Royal");
    }

    function testVerticalInputEdgesAndChunkIndependence() external view {
        (bytes memory masks, uint32[] memory ends, bytes32[] memory hashes) = V.vertical();
        P.State memory initial = P.genesis(V.SEED, false);
        bytes32 prior = P.commitment(initial);
        P.State memory chunked = this._replay(initial, prior, masks, ends, hashes);
        P.State memory single = harness.advance(initial, prior, masks);
        require(P.commitment(chunked) == P.commitment(single), "chunk independence");
        require(P.wholeMetres(single) == V.VERTICAL_METRES, "whole metres");
    }

    function testFullTickLimit() external {
        (bytes memory masks, uint32[] memory ends, bytes32[] memory hashes) = V.late();
        P.State memory prior = V.latePrior();
        P.State memory end = this._replay(prior, V.LATEPRIOR_HASH, masks, ends, hashes);
        require(end.tick == P.MAX_RUN_TICKS, "full tick limit");
        require(P.wholeMetres(end) == V.LATE_METRES, "late metres");
        require(P.speedAt(end.distanceMm) == 18_000, "speed cap");
        P.checkTerminal(end, P.TerminalReason.MaxTicks);
        P.checkTerminal(end, P.TerminalReason.Cutoff);
        _reject(
            abi.encodeCall(harness.advance, (prior, V.LATEPRIOR_HASH, bytes.concat(masks, hex"00"))),
            abi.encodeWithSelector(P.InvalidBatchLength.selector)
        );
        P.State memory penultimate = harness.advance(prior, V.LATEPRIOR_HASH, _prefix255(masks));
        bytes memory lastTwo = new bytes(2);
        lastTwo[0] = masks[255];
        _reject(
            abi.encodeCall(harness.advance, (penultimate, hashes[0], lastTwo)),
            abi.encodeWithSelector(P.InvalidBatchLength.selector)
        );
        _reject(
            abi.encodeCall(harness.advance, (end, P.commitment(end), hex"00")),
            abi.encodeWithSelector(P.InvalidBatchLength.selector)
        );
        _reject(
            abi.encodeCall(harness.terminal, (end, P.TerminalReason.Death)),
            abi.encodeWithSelector(P.InvalidTerminal.selector)
        );
    }

    function _prefix255(bytes memory masks) private pure returns (bytes memory prefix) {
        prefix = new bytes(255);
        for (uint256 i; i < prefix.length; ++i) {
            prefix[i] = masks[i];
        }
    }

    function testSpeedRampAndCapTransition() external view {
        (bytes memory masks, uint32[] memory ends, bytes32[] memory hashes) = V.ramp();
        P.State memory prior = V.rampPrior();
        require(P.speedAt(prior.distanceMm) < 18_000, "ramping speed");
        P.State memory end = this._replay(prior, V.RAMPPRIOR_HASH, masks, ends, hashes);
        require(P.speedAt(end.distanceMm) == 18_000, "capped speed");
        require(P.wholeMetres(end) == V.RAMP_METRES, "ramp metres");
    }

    function testRejectsInvalidAuthenticationAndInputs() external {
        P.State memory initial = P.genesis(V.SEED, false);
        bytes32 prior = P.commitment(initial);
        initial.distanceMm = 10_000;
        _reject(
            abi.encodeCall(harness.advance, (initial, prior, hex"00")),
            abi.encodeWithSelector(P.UnauthenticatedState.selector)
        );
        initial = P.genesis(V.SEED, false);
        _reject(
            abi.encodeCall(harness.advance, (initial, prior, hex"0004")),
            abi.encodeWithSelector(P.InvalidMask.selector, 1)
        );
        _reject(
            abi.encodeCall(harness.advance, (initial, prior, hex"")),
            abi.encodeWithSelector(P.InvalidBatchLength.selector)
        );
        _reject(
            abi.encodeCall(harness.advance, (initial, prior, new bytes(257))),
            abi.encodeWithSelector(P.InvalidBatchLength.selector)
        );
    }

    function testTerminalReasonsAndMasksAfterDeath() external {
        P.State memory initial = P.genesis(V.SEED, false);
        bytes32 prior = P.commitment(initial);
        P.checkTerminal(initial, P.TerminalReason.Forfeit);
        P.checkTerminal(initial, P.TerminalReason.Cutoff);
        _reject(
            abi.encodeCall(harness.terminal, (initial, P.TerminalReason.None)),
            abi.encodeWithSelector(P.InvalidTerminal.selector)
        );
        _reject(
            abi.encodeCall(harness.terminal, (initial, P.TerminalReason.Death)),
            abi.encodeWithSelector(P.InvalidTerminal.selector)
        );
        _reject(
            abi.encodeCall(harness.terminal, (initial, P.TerminalReason.MaxTicks)),
            abi.encodeWithSelector(P.InvalidTerminal.selector)
        );

        (bytes memory masks,,) = V.collision0();
        P.State memory dead = harness.advance(initial, prior, masks);
        _reject(
            abi.encodeCall(harness.advance, (initial, prior, bytes.concat(masks, hex"00"))),
            abi.encodeWithSelector(P.TrailingMasks.selector, masks.length)
        );
        _reject(
            abi.encodeCall(harness.advance, (dead, P.commitment(dead), hex"00")),
            abi.encodeWithSelector(P.TrailingMasks.selector, 0)
        );
        _reject(
            abi.encodeCall(harness.terminal, (dead, P.TerminalReason.Cutoff)),
            abi.encodeWithSelector(P.InvalidTerminal.selector)
        );
    }

    function _reject(bytes memory callData, bytes memory expected) private {
        (bool ok, bytes memory actual) = address(harness).call(callData);
        require(!ok && keccak256(actual) == keccak256(expected), "expected revert");
    }

    function testMeasurements() external {
        P.State memory initial = P.genesis(V.SEED, false);
        bytes32 prior = P.commitment(initial);
        _measure("genesis 1 mask, gas", initial, prior, hex"01");
        (bytes memory shortMasks,,) = V.vertical();
        _measure("vertical 64 masks, gas", initial, prior, shortMasks);
        (bytes memory lateMasks,,) = V.late();
        _measure("late 256 masks, gas", V.latePrior(), V.LATEPRIOR_HASH, lateMasks);
        emit log_named_uint("harness deployed runtime, bytes", address(harness).code.length);
    }

    function _measure(string memory label, P.State memory prior, bytes32 hash, bytes memory masks) private {
        uint32 expectedTick = prior.tick + uint32(masks.length);
        uint256 before = gasleft();
        P.State memory end = harness.advance(prior, hash, masks);
        uint256 used = before - gasleft();
        require(end.tick == expectedTick, "measurement tick");
        emit log_named_uint(label, used);
    }
}
