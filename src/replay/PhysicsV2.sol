// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Integer transition for peperun-physics/2.
library PhysicsV2 {
    bytes32 internal constant RULES_HASH = keccak256("peperun-physics/2");
    uint32 internal constant MAX_RUN_TICKS = 432_000;
    uint256 internal constant MAX_BATCH_TICKS = 256;

    bytes32 private constant COURSE_TAG = keccak256("PEPE_RUN_COURSE_PRF_V2");
    uint32 private constant SPAWN_AHEAD_MM = 20_000;
    uint32 private constant RETAIN_BEHIND_MM = 4_640;

    // Tables are indexed by level. Thresholds are cumulative.
    bytes7 private constant MIN_GAP = hex"48423c3834302e";
    bytes7 private constant EXTRA_GAP = hex"302c2824201c18";
    bytes7 private constant SMALL_END = hex"3c281e1e1c1a19";
    bytes7 private constant TALL_END = hex"64463737353332";
    bytes7 private constant WIDE_END = hex"64464b4b4b4948";
    bytes4 private constant WIDTH_PX = hex"18163840";
    bytes4 private constant BOTTOM_PX = hex"0000001e";
    bytes4 private constant HEIGHT_PX = hex"1e2e1c78";

    enum TerminalReason {
        None,
        Death,
        MaxTicks,
        Forfeit,
        Cutoff
    }

    error UnauthenticatedState();
    error InvalidBatchLength();
    error InvalidMask(uint256 index);
    error TrailingMasks(uint256 index);
    error InvalidTerminal();

    struct Obstacle {
        uint32 id;
        uint32 worldMm;
        uint8 kind;
        uint8 gapTicks;
    }

    /// @dev Canonical continuation fields. Speed, height and obstacle views are
    /// derived from distanceMm, yQ8 and worldMm. Zero savedAtTick means no
    /// revive; zero killedBy means alive. On death, deathTick equals tick.
    /// Unused obstacle slots are zero. The JS engine caps the window at 16.
    struct State {
        bytes32 seed;
        bool royal;
        uint32 tick;
        uint32 distanceMm;
        uint8 distanceRem;
        int32 yQ8;
        int32 vyQ8;
        uint8 prevButtons;
        uint8 jumpBuffer;
        uint32 jumps;
        uint32 savedAtTick;
        uint32 killedBy;
        uint32 nextSpawnMm;
        uint32 nextObstacleId;
        uint8 obstacleCount;
        Obstacle[16] obstacles;
    }

    /// @param royal The purchased entry's immutable Royal snapshot.
    function genesis(bytes32 seed, bool royal) internal pure returns (State memory s) {
        s.seed = seed;
        s.royal = royal;
        s.nextSpawnMm = 30_000;
        s.nextObstacleId = 1;
    }

    /// @dev Internal ABI commitment, separate from the JS JSON state hash.
    function commitment(State memory s) internal pure returns (bytes32) {
        return keccak256(abi.encode(RULES_HASH, s));
    }

    /// @dev The caller must source expectedPrior from genesis with the entry's
    /// verified seed and Royal snapshot, or from its own previously verified
    /// result for that same entry and transcript cursor. A user-supplied hash
    /// cannot authenticate a user-supplied state. This mutates prior in memory.
    /// Each byte is one held mask, including zero. Dead runs reject all further
    /// masks, including masks in later chunks.
    function advance(State memory prior, bytes32 expectedPrior, bytes calldata masks)
        internal
        pure
        returns (State memory)
    {
        uint256 length = masks.length;
        if (length == 0 || length > MAX_BATCH_TICKS) revert InvalidBatchLength();
        if (commitment(prior) != expectedPrior) revert UnauthenticatedState();
        for (uint256 i; i < length; ++i) {
            if (prior.killedBy != 0) revert TrailingMasks(i);
            if (prior.tick >= MAX_RUN_TICKS) revert InvalidBatchLength();
            uint8 mask = uint8(masks[i]);
            if (mask > 3) revert InvalidMask(i);
            _step(prior, mask);
        }
        return prior;
    }

    /// @dev The caller must authenticate the state and prove a forfeit or
    /// cutoff independently. A cutoff can coincide with the tick limit.
    /// Death takes precedence even on the last permitted tick. Disconnect
    /// and invalidation are excluded by the score finalizer.
    function checkTerminal(State memory s, TerminalReason reason) internal pure {
        if (s.killedBy != 0) {
            if (reason == TerminalReason.Death) return;
        } else if (s.tick <= MAX_RUN_TICKS) {
            if (reason == TerminalReason.Forfeit || reason == TerminalReason.Cutoff) return;
            if (reason == TerminalReason.MaxTicks && s.tick == MAX_RUN_TICKS) return;
        }
        revert InvalidTerminal();
    }

    function wholeMetres(State memory s) internal pure returns (uint32) {
        return s.distanceMm / 1000;
    }

    function courseBlock(bytes32 seed, uint256 counter) internal pure returns (bytes32) {
        return keccak256(abi.encode(COURSE_TAG, seed, counter));
    }

    function speedAt(uint32 distanceMm) internal pure returns (uint32) {
        uint32 speed = 7000 + distanceMm / 80;
        return speed > 18_000 ? 18_000 : speed;
    }

    function _step(State memory s, uint8 mask) private pure {
        _vertical(s, mask);
        uint32 total = speedAt(s.distanceMm) + s.distanceRem;
        s.distanceMm += total / 60;
        s.distanceRem = uint8(total % 60);
        ++s.tick;

        _trim(s);
        while (s.nextSpawnMm < s.distanceMm + SPAWN_AHEAD_MM) {
            _spawn(s);
        }
        _collide(s);
    }

    function _vertical(State memory s, uint8 mask) private pure {
        bool jumpHeld = (mask & 1) != 0;
        if (!jumpHeld) {
            s.jumpBuffer = 0;
        } else if ((s.prevButtons & 1) == 0) {
            s.jumpBuffer = 7;
        } else if (s.jumpBuffer != 0) {
            --s.jumpBuffer;
        }
        s.prevButtons = mask;

        if (s.yQ8 == 0) {
            if (s.jumpBuffer == 0) return;
            s.vyQ8 = 2458;
            s.jumpBuffer = 0;
            ++s.jumps;
        }

        if (!jumpHeld && s.vyQ8 > 768) s.vyQ8 = 768;
        s.yQ8 += s.vyQ8;
        s.vyQ8 -= (mask & 2) != 0 ? int32(369) : int32(123);
        if (s.yQ8 <= 0) {
            s.yQ8 = 0;
            s.vyQ8 = 0;
        }
    }

    function _width(uint8 kind) private pure returns (uint32) {
        return uint32(uint8(WIDTH_PX[kind])) * 20;
    }

    function _trim(State memory s) private pure {
        uint256 dropped = 0;
        uint256 count = s.obstacleCount;
        while (dropped < count) {
            Obstacle memory ob = s.obstacles[dropped];
            if (ob.worldMm + _width(ob.kind) + RETAIN_BEHIND_MM >= s.distanceMm) break;
            ++dropped;
        }
        if (dropped == 0) return;
        uint256 retained = count - dropped;
        for (uint256 i; i < retained; ++i) {
            s.obstacles[i] = s.obstacles[i + dropped];
        }
        for (uint256 i = retained; i < count; ++i) {
            delete s.obstacles[i];
        }
        s.obstacleCount = uint8(retained);
    }

    function _draw(bytes32 seed, uint256 counter, uint256 range) private pure returns (uint8) {
        return uint8((uint256(uint32(bytes4(courseBlock(seed, counter)))) * range) >> 32);
    }

    function _spawn(State memory s) private pure {
        uint32 x = s.nextSpawnMm;
        uint32 level = x / 150_000;
        if (level > 6) level = 6;

        // The JS generator takes exactly two draws per obstacle.
        uint256 counter = uint256(s.nextObstacleId - 1) * 2;
        uint8 roll = _draw(s.seed, counter, 100);
        uint8 kind = roll < uint8(SMALL_END[level])
            ? 0
            : roll < uint8(TALL_END[level]) ? 1 : roll < uint8(WIDE_END[level]) ? 2 : 3;
        uint8 gapTicks = uint8(MIN_GAP[level]) + _draw(s.seed, counter + 1, uint8(EXTRA_GAP[level]) + 1);
        s.obstacles[s.obstacleCount++] = Obstacle(s.nextObstacleId++, x, kind, gapTicks);

        uint32 end = x + _width(kind);
        uint32 speed = speedAt(end + uint32(gapTicks) * 300);
        s.nextSpawnMm = end + (uint32(gapTicks) * speed + 59) / 60;
    }

    function _collide(State memory s) private pure {
        uint32 height = uint32(s.yQ8) >> 8;
        uint32 top = height + (s.yQ8 == 0 && (s.prevButtons & 2) != 0 ? 24 : 44);
        // The minimum spawn gap exceeds the collision window, so at most
        // one reachable obstacle overlaps horizontally on a tick.
        uint256 count = s.obstacleCount;
        for (uint256 i; i < count; ++i) {
            Obstacle memory ob = s.obstacles[i];
            if (ob.worldMm >= s.distanceMm) break;
            if (ob.worldMm + _width(ob.kind) + 640 <= s.distanceMm) continue;
            uint32 bottom = uint8(BOTTOM_PX[ob.kind]);
            if (bottom >= top || bottom + uint8(HEIGHT_PX[ob.kind]) <= height) continue;

            if (s.royal && s.savedAtTick == 0) {
                s.savedAtTick = s.tick;
                for (uint256 j = i + 1; j < count; ++j) {
                    s.obstacles[j - 1] = s.obstacles[j];
                }
                delete s.obstacles[count - 1];
                --s.obstacleCount;
            } else {
                s.killedBy = ob.id;
            }
            return;
        }
    }
}
