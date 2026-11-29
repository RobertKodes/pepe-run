// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PhysicsV2 as P} from "../../src/replay/PhysicsV2.sol";
import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {LiveInputs} from "../../src/replay/LiveInputs.sol";
import {EntryFixture} from "../live-inputs/LiveInputs.t.sol";
import {RunArcadeTestCase, MockIMD} from "../arcade/RunArcade.t.sol";
import {deployArcade} from "../launch/ArcadeDeploy.sol";
import {EnvelopeMeta, EnvelopeRle0, EnvelopeRle1, EnvelopeRle2, EnvelopeRle3, EnvelopeRle4} from "./EnvelopeData.sol";
import {ReplayHost, ReplayLogic, ReplayCalc} from "./EnvelopeProto.sol";

interface VmEnv {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function chainId(uint256) external;
    function warp(uint256) external;
    function roll(uint256) external;
    function prank(address) external;
    function etch(address, bytes calldata) external;
    function setBlockhash(uint256, bytes32) external;
    function expectRevert(bytes4) external;
    function toString(uint256) external returns (string memory);
}

/// @dev Measures the cost of closing F-01/F-02/F-03/CR-03 inside RunVerifier+RunArcade and reproduces the failure cases.
///      Every test prints one `ENVELOPE_JSON {...}` line that check.mjs parses. All of it is fixture evidence.
contract EnvelopeTest is RunArcadeTestCase {
    event log_string(string);

    VmEnv private constant V = VmEnv(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant HOST = address(uint160(0xe5ca1e));
    uint256 private constant ENTRY = 7;
    uint256 private constant NONCE = 99;
    uint256 private constant KEY = 771;
    uint256 private constant START = 1_700_000_000;
    uint256 private constant EPOCH_N = 2900;

    ReplayCalc private calc;
    EntryFixture private fixtureLedger;
    ReplayHost private host;
    bytes private masks; // the whole surviving 432000-tick transcript, one byte per held mask

    // ------------------------------------------------------------------ helpers
    function _expand() private {
        bytes[5] memory parts = [EnvelopeRle0.data(), EnvelopeRle1.data(), EnvelopeRle2.data(), EnvelopeRle3.data(), EnvelopeRle4.data()];
        bytes memory out = new bytes(EnvelopeMeta.TICKS);
        uint256 o;
        for (uint256 p; p < 5; ++p) {
            bytes memory d = parts[p];
            for (uint256 i; i + 1 < d.length; i += 2) {
                uint8 m = uint8(d[i]);
                uint256 n = uint8(d[i + 1]);
                for (uint256 k; k < n; ++k) out[o++] = bytes1(m);
            }
        }
        require(o == EnvelopeMeta.TICKS, "transcript length");
        masks = out;
    }

    function _slice(uint256 from, uint256 len) private view returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) out[i] = masks[from + i];
    }

    function _j(string memory k, uint256 v) private returns (string memory) {
        return string.concat('"', k, '":', V.toString(v));
    }

    function _emit(string memory name, string memory body) private {
        emit log_string(string.concat('ENVELOPE_JSON {"case":"', name, '",', body, "}"));
    }

    /// @dev zero and nonzero calldata byte counts
    function _cd(bytes memory data) private pure returns (uint256 z, uint256 nz) {
        for (uint256 i; i < data.length; ++i) {
            if (data[i] == 0) ++z;
            else ++nz;
        }
    }

    /// @dev EIP-7623 floor: 21000 + 10 * (zero + 4 * nonzero) versus standard 21000 + 4*zero + 16*nonzero.
    function _intrinsic(bytes memory data) private pure returns (uint256 std, uint256 floor_) {
        (uint256 z, uint256 nz) = _cd(data);
        std = 21_000 + 4 * z + 16 * nz;
        floor_ = 21_000 + 10 * (z + 4 * nz);
    }

    function _setUpHost() private returns (RunVerifier ver) {
        V.chainId(1);
        V.warp(START);
        V.roll(1000);
        ver = new RunVerifier();
        calc = new ReplayCalc();
        fixtureLedger = new EntryFixture();
        V.etch(HOST, type(ReplayHost).runtimeCode);
        host = ReplayHost(HOST);
        host.init(fixtureLedger, ver);
        address wallet = V.addr(KEY);
        V.prank(HOST);
        bytes32 commitment = ver.seedCommitment(wallet, NONCE, EnvelopeMeta.SECRET);
        fixtureLedger.setEntry(ENTRY, wallet, commitment, bytes32(0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338));
        _expand();
    }

    function _openHost() private {
        // EntryFixture records entryBlock = 1; capture needs block.number > 3 and blockhash(3) available.
        V.roll(10);
        V.setBlockhash(3, EnvelopeMeta.BLOCK_HASH);
        host.capture(ENTRY);
        host.open(ENTRY, NONCE, EnvelopeMeta.SECRET);
    }

    // ------------------------------------------------------------------ 1. genesis-anchored full replay
    struct Stats {
        uint256 txs;
        uint256 execTotal;
        uint256 execMax;
        uint256 execMin;
        uint256 stdIntrinsicTotal;
        uint256 floorIntrinsicTotal;
        uint256 txGasStdTotal;
        uint256 txGasFloorTotal;
        uint256 txGasMax;
        uint256 calldataMax;
        uint256 calldataTotal;
        uint256 nzTotal;
        uint256 zTotal;
    }

    bytes32 private rolling;

    function _account(Stats memory st, bytes memory cd, uint256 g) private pure {
        (uint256 std, uint256 fl) = _intrinsic(cd);
        (uint256 z, uint256 nz) = _cd(cd);
        ++st.txs;
        st.execTotal += g;
        if (g > st.execMax) st.execMax = g;
        if (g < st.execMin) st.execMin = g;
        st.txGasStdTotal += std + g;
        st.txGasFloorTotal += (fl > std ? fl : std) + g; // protocol charges max(standard, floor) intrinsic plus exec
        if (std + g > st.txGasMax) st.txGasMax = std + g;
        if (cd.length > st.calldataMax) st.calldataMax = cd.length;
        st.calldataTotal += cd.length;
        st.zTotal += z;
        st.nzTotal += nz;
    }

    function _step(Stats memory st, P.State memory s, uint256 from) private returns (P.State memory) {
        bytes memory chunk = _slice(from, EnvelopeMeta.TICKS - from < 256 ? EnvelopeMeta.TICKS - from : 256);
        bytes memory cd = abi.encodeCall(host.advanceChunk, (ENTRY, s, chunk));
        uint256 g = gasleft();
        host.advanceChunk(ENTRY, s, chunk);
        g -= gasleft();
        _account(st, cd, g);
        s = calc.advance(s, calc.commitment(s), chunk);
        rolling = keccak256(abi.encodePacked(rolling, host.cursor(ENTRY)));
        require(host.cursor(ENTRY) == P.commitment(s), "cursor");
        return s;
    }

    function testFullReplayFromAuthenticatedGenesis() external {
        _setUpHost();
        _openHost();
        // genesis is derived on-chain by the host (RunVerifier.deriveSeed) and must equal the JS fixture seed.
        P.State memory s = P.genesis(EnvelopeMeta.SEED, false);
        require(host.cursor(ENTRY) == P.commitment(s), "on-chain genesis != fixture genesis (seed derivation)");
        Stats memory st;
        st.execMin = type(uint256).max;
        rolling = bytes32(0);
        for (uint256 from; from < EnvelopeMeta.TICKS; from += 256) {
            s = _step(st, s, from);
        }
        require(s.tick == EnvelopeMeta.TICKS && s.killedBy == 0, "survived to cap");
        require(rolling == EnvelopeMeta.ROLLING_COMMITMENT, "every chunk commitment equals the JS engine");
        require(host.cursor(ENTRY) == EnvelopeMeta.FINAL_COMMITMENT, "final commitment equals JS");
        require(P.wholeMetres(s) == EnvelopeMeta.METRES, "metres");
        uint256 g2 = gasleft();
        host.finish(ENTRY, s, P.TerminalReason.MaxTicks);
        g2 -= gasleft();
        require(host.provenMetres(ENTRY) == EnvelopeMeta.METRES && host.finished(ENTRY), "finish");
        string memory body = _j("txs", st.txs);
        body = _add(body, "execTotal", st.execTotal);
        body = _add(body, "execMax", st.execMax);
        body = _add(body, "execMin", st.execMin);
        body = _add(body, "txGasStdTotal", st.txGasStdTotal);
        body = _add(body, "txGasFloorAwareTotal", st.txGasFloorTotal);
        body = _add(body, "txGasMax", st.txGasMax);
        body = _add(body, "calldataMax", st.calldataMax);
        body = _add(body, "calldataTotal", st.calldataTotal);
        body = _add(body, "zeroBytes", st.zTotal);
        body = _add(body, "nonzeroBytes", st.nzTotal);
        body = _add(body, "finishExec", g2);
        body = _add(body, "metres", EnvelopeMeta.METRES);
        body = _add(body, "obstacles", EnvelopeMeta.OBSTACLES);
        _emit("fullReplay", body);
    }

    function _add(string memory body, string memory k, uint256 v) private returns (string memory) {
        return string.concat(body, ",", _j(k, v));
    }

    function testGasPerTickLinearFit() external {
        _setUpHost();
        _openHost();
        P.State memory s = P.genesis(EnvelopeMeta.SEED, false);
        // advance to a late, busy state (tick 400,000 = mid-run at the speed cap) off-chain-style, then time 1/128/256.
        uint256 at = 400_000;
        for (uint256 from; from < at; from += 256) {
            uint256 len = at - from < 256 ? at - from : 256;
            bytes memory chunk = _slice(from, len);
            s = calc.advance(s, calc.commitment(s), chunk);
        }
        uint256[3] memory sizes = [uint256(1), 128, 256];
        uint256[3] memory used;
        for (uint256 k; k < 3; ++k) {
            used[k] = _timedCalc(s, at, sizes[k]);
        }
        // fixed = g1 - perTick; perTick from the 128 -> 256 slope
        uint256 perTick = (used[2] - used[1]) / 128;
        uint256 fixedCost = used[0] - perTick;
        _emit(
            "gasLinearFit",
            string.concat(_j("at1", used[0]), ",", _j("at128", used[1]), ",", _j("at256", used[2]), ",", _j("perTickMarginal", perTick), ",", _j("fixedPerCall", fixedCost))
        );
    }

    function _timedCalc(P.State memory s, uint256 at, uint256 n) private returns (uint256 g) {
        // measure the pure advance (library cost) inside a call, without storage, so it isolates the replay kernel
        bytes memory chunk = _slice(at, n);
        bytes32 c = calc.commitment(s);
        g = gasleft();
        calc.advance(s, c, chunk);
        g -= gasleft();
    }

    // ------------------------------------------------------------------ 2. full signed journal over simulated time
    function _append(LiveInputs j, uint256 n, uint256 t0) private returns (uint256 g, uint256 cdLen, uint256 std) {
        V.warp(t0 + (n + 1) * 60 + 1); // inside [end-2, end+30]: simulated, never waiting 2 hours
        V.roll(block.number + 5);
        (LiveInputs.WindowInput memory w, bytes memory sig) = _signedWindow(j, n, uint64(block.timestamp + 120));
        bytes memory cd = abi.encodeCall(j.append, (ENTRY, w, sig));
        (std,) = _intrinsic(cd);
        cdLen = cd.length;
        g = gasleft();
        j.append(ENTRY, w, sig);
        g -= gasleft();
        std += g;
    }

    function testJournalTwoHoursSimulatedTime() external {
        _setUpHost();
        LiveInputs j = new LiveInputs(fixtureLedger);
        V.prank(V.addr(KEY));
        uint256 g = gasleft();
        j.begin(ENTRY);
        uint256 gBegin = g - gasleft();
        uint256 t0 = block.timestamp;
        uint256 windows = EnvelopeMeta.TICKS / 3600;
        uint256[4] memory acc; // exec total, max, tx-gas total, calldata total
        for (uint256 n; n < windows; ++n) {
            (uint256 gw, uint256 cl, uint256 tx_) = _append(j, n, t0);
            acc[0] += gw;
            if (gw > acc[1]) acc[1] = gw;
            acc[2] += tx_;
            acc[3] += cl;
        }
        V.warp(t0 + 7_200 + 1);
        uint256 gSeal = _seal(j);
        require(j.isSealed(ENTRY), "sealed");
        string memory body = _j("windows", windows);
        body = _add(body, "begin", gBegin);
        body = _add(body, "windowMax", acc[1]);
        body = _add(body, "seal", gSeal);
        body = _add(body, "execTotal", acc[0] + gBegin + gSeal);
        body = _add(body, "txGasStdTotal", acc[2] + 2 * 21_000 + gBegin + gSeal);
        body = _add(body, "windowCalldataTotal", acc[3]);
        body = _add(body, "signaturesSerial", windows + 1);
        body = _add(body, "simulatedSeconds", 7_201);
        body = _add(body, "minSequentialInclusions", windows + 2);
        _emit("journal", body);
    }

    function _seal(LiveInputs j) private returns (uint256 g) {
        (,,,, bytes32 prefix,) = j.journals(ENTRY);
        uint64 dl = uint64(block.timestamp + 120);
        (uint8 v2, bytes32 r2, bytes32 s2) = V.sign(KEY, j.sealDigest(ENTRY, uint32(EnvelopeMeta.TICKS), prefix, dl));
        g = gasleft();
        j.seal(ENTRY, uint32(EnvelopeMeta.TICKS), dl, abi.encodePacked(r2, s2, v2));
        g -= gasleft();
    }

    function _pack(uint256 from, uint256 ticks) private view returns (bytes memory out) {
        out = new bytes((ticks + 3) / 4);
        for (uint256 i; i < ticks; ++i) {
            out[i / 4] = bytes1(uint8(out[i / 4]) | (uint8(masks[from + i]) << uint8(2 * (i % 4))));
        }
    }

    // ------------------------------------------------------------------ 3. failure reproductions on the real contracts
    function _setUpReal() private returns (MockIMD token) {
        V.chainId(1);
        V.warp(331_200 + EPOCH_N * 604_800 + 100);
        V.etch(IMD, type(MockIMD).runtimeCode);
        token = MockIMD(IMD);
        verifier = new RunVerifier();
        alice = V.addr(aliceKey);
        arcade = deployArcade(verifier, address(this), V.addr(authKey), V.addr(scoreKey), V.addr(replayKey), IArcadeToken(IMD));
        token.mint(alice, 1000 * E);
    }

    function _buyEntry(MockIMD token) private returns (uint256 id) {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a, authKey);
        V.prank(alice);
        token.approve(address(arcade), E);
        V.prank(alice);
        id = arcade.purchase(a, sig);
    }

    /// F-02 / delay = withholding: both score signers offline. A valid full replay cannot be recorded; the pot rolls over.
    function testBothScoreSignersOfflineJackpotRollsOver() external {
        MockIMD token = _setUpReal();
        uint256 id = _buyEntry(token);
        RunVerifier.Score memory s = _score(id, 129_119);
        bytes memory forged = _sigScore(s, aliceKey); // the player (not a score role) signs: no signer-independent path
        V.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, forged, forged);
        V.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, "", "");
        bytes memory one = _sigScore(s, scoreKey); // one signer alone is not enough either
        V.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, one, "");
        _toEnd(EPOCH_N); // signatures arrive late: worthless
        bytes memory two = _sigScore(_score(id, 129_119), replayKey);
        s = _score(id, 129_119);
        one = _sigScore(s, scoreKey);
        two = _sigScore(s, replayKey);
        V.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, one, two);
        uint256 pot = arcade.weekOf(EPOCH_N).pot;
        arcade.settle();
        require(arcade.weekOf(EPOCH_N).bestEntryId == 0, "no winner");
        require(arcade.weekOf(EPOCH_N + 1).pot == pot && pot == E / 2, "rolled over");
        _emit("scoreSignersOffline", string.concat(_j("potRolledOver", pot), ",", _j("winner", 0), ',"entryHadValidSurvivingRun":true'));
    }

    /// F-01: two keys sign any score for an entry that never played (still reproduced; not closable off-chain).
    function testCollusionStillCrownsUnplayedEntryOnCurrentContracts() external {
        MockIMD token = _setUpReal();
        uint256 id = _buyEntry(token);
        RunVerifier.Score memory s = _score(id, 129_600);
        s.replayHash = bytes32(0); // no seed opening, no transcript anywhere
        arcade.submitScore(s, _sigScore(s, scoreKey), _sigScore(s, replayKey));
        _toEnd(EPOCH_N);
        arcade.settle();
        require(arcade.weekOf(EPOCH_N).bestEntryId == id && arcade.weekOf(EPOCH_N).bestMeters == 129_600, "collusion crowned");
        // 129,600 m is above the max any physics/2 survivor can reach (see fullReplay.metres), so a replay would reject it
        require(EnvelopeMeta.METRES < 129_600, "replay bound is lower than the contract ceiling");
        _emit("collusion", string.concat(_j("crownedMetres", 129_600), ",", _j("maxGenuineMetres", EnvelopeMeta.METRES)));
    }

    /// F-03 / custodian-withheld seed: the ledger never sees an opening, and with an on-chain opening no one else can open it.
    function testCustodianWithheldSeed() external {
        _setUpHost();
        // custodian never reveals the secret: the cursor cannot start for anyone.
        V.roll(10);
        V.setBlockhash(3, EnvelopeMeta.BLOCK_HASH);
        host.capture(ENTRY);
        P.State memory g0 = P.genesis(EnvelopeMeta.SEED, false);
        V.expectRevert(ReplayLogic.NotOpened.selector);
        host.advanceChunk(ENTRY, g0, _slice(0, 256));
        V.expectRevert(ReplayLogic.BadOpening.selector);
        host.open(ENTRY, NONCE, keccak256("guessed secret"));
        V.expectRevert(ReplayLogic.BadOpening.selector);
        host.open(ENTRY, NONCE + 1, EnvelopeMeta.SECRET); // nonce is also part of the commitment
        require(host.cursor(ENTRY) == bytes32(0), "still unopened after the run, the window and the week");
        // blockhash window: nobody captured within 256 blocks -> permanently unavailable (no history precompile in cancun).
        fixtureLedger.setEntry(8, V.addr(KEY), keccak256("c8"), bytes32(0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338));
        V.roll(10 + 300);
        V.expectRevert(ReplayLogic.BlockhashUnavailable.selector);
        host.capture(8);
        // on the CURRENT contracts a score for the same never-opened seed is accepted with a zero replay hash (F-03)
        MockIMD token = _setUpReal();
        uint256 id = _buyEntry(token);
        RunVerifier.Score memory s = _score(id, 1);
        s.replayHash = bytes32(0);
        arcade.submitScore(s, _sigScore(s, scoreKey), _sigScore(s, replayKey));
        _emit("custodianWithheldSeed", string.concat(_j("blockhashWindowBlocks", 256), ',"currentLedgerChecksOpening":false'));
    }

    function _wdigest(LiveInputs j, uint256 n, bytes memory packed, uint64 deadline) private view returns (bytes32) {
        (,,,, bytes32 prev,) = j.journals(ENTRY);
        return j.windowDigest(ENTRY, uint32(n), uint32(n * 3600), 3600, keccak256(packed), prev, deadline);
    }

    function _signedWindow(LiveInputs j, uint256 n, uint64 deadline)
        private
        returns (LiveInputs.WindowInput memory w, bytes memory sig)
    {
        bytes memory packed = _pack(n * 3600, 3600);
        (uint8 v, bytes32 r, bytes32 sg) = V.sign(KEY, _wdigest(j, n, packed, deadline));
        w = LiveInputs.WindowInput(uint16(n), uint32(n * 3600), 3600, packed, deadline);
        sig = abi.encodePacked(r, sg, v);
    }

    /// Missed window: the 60 s journal windows allow 30 s lateness; a missed window cannot be skipped, so the run is unsealable.
    function testMissedWindowMakesRunUnsealable() external {
        _setUpHost();
        LiveInputs j = new LiveInputs(fixtureLedger);
        V.prank(V.addr(KEY));
        j.begin(ENTRY);
        V.warp(block.timestamp + 60 + 31); // window 0 deadline (end + 30 s) missed by one second
        uint64 deadline = uint64(block.timestamp + 600);
        (LiveInputs.WindowInput memory w, bytes memory sig) = _signedWindow(j, 0, deadline);
        V.expectRevert(LiveInputs.WindowTiming.selector);
        j.append(ENTRY, w, sig);
        // window 1 cannot be appended around the gap: numbering and ticks are contiguous
        (w, sig) = _signedWindow(j, 1, deadline);
        V.expectRevert(LiveInputs.WindowOrder.selector);
        j.append(ENTRY, w, sig);
        V.warp(block.timestamp + 7_200);
        V.expectRevert(LiveInputs.WindowOrder.selector);
        j.seal(ENTRY, 432_000, uint64(block.timestamp + 600), sig);
        require(!j.isSealed(ENTRY), "unsealable");
        _emit("missedWindow", string.concat(_j("lateSecondsAllowed", 30), ',"recoverable":false'));
    }

    /// Cross-entry transcript: one signed window / one transcript cannot be moved to another entry or seed.
    function testCrossEntryTranscript() external {
        _setUpHost();
        LiveInputs j = new LiveInputs(fixtureLedger);
        fixtureLedger.setEntry(8, V.addr(KEY), keccak256("c8"), bytes32(0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338));
        V.prank(V.addr(KEY));
        j.begin(ENTRY);
        V.prank(V.addr(KEY));
        j.begin(8);
        V.warp(block.timestamp + 61);
        _crossWindow(j);
        uint256 deathTick = _otherSeedDeath();
        _emit("crossEntry", string.concat(_j("otherSeedDeathTick", deathTick), ',"signatureReplayRejected":true,"commitmentReplayRejected":true'));
    }

    function _crossWindow(LiveInputs j) private {
        bytes memory packed = _pack(0, 3600);
        (,,,, bytes32 pa,) = j.journals(ENTRY);
        uint64 dl = uint64(block.timestamp + 600);
        (uint8 v, bytes32 r, bytes32 s) = V.sign(KEY, j.windowDigest(ENTRY, 0, 0, 3600, keccak256(packed), pa, dl));
        LiveInputs.WindowInput memory w = LiveInputs.WindowInput(0, 0, 3600, packed, dl);
        V.expectRevert(LiveInputs.InvalidSignature.selector);
        j.append(8, w, abi.encodePacked(r, s, v)); // same wallet, other entry: digest binds entryId and prefix
    }

    function _otherSeedDeath() private returns (uint256 deathTick) {
        // The same masks on a different course seed die early: the physics, not a signature, rejects them.
        bytes32 otherSeed = keccak256("another entry seed");
        P.State memory st = P.genesis(otherSeed, false);
        bool died;
        for (uint256 from; from < 40_000 && !died; from += 256) {
            bytes memory chunk = _slice(from, 256);
            bytes32 c = calc.commitment(st);
            try calc.advance(st, c, chunk) returns (P.State memory next) {
                st = next;
                if (st.killedBy != 0) {
                    died = true;
                    deathTick = st.tick;
                }
            } catch (bytes memory reason) {
                // PhysicsV2 rejects masks submitted after death: the transcript is invalid for this seed.
                require(bytes4(reason) == P.TrailingMasks.selector, "unexpected failure");
                uint256 idx;
                assembly {
                    idx := mload(add(reason, 36))
                }
                died = true;
                deathTick = from + idx;
            }
        }
        require(died, "transcript for another seed must not survive");
        P.State memory a0 = P.genesis(EnvelopeMeta.SEED, false);
        P.State memory b0 = P.genesis(otherSeed, false);
        bytes32 ca = calc.commitment(a0);
        require(ca != calc.commitment(b0), "genesis commitment binds the seed");
        bytes memory first = _slice(0, 256);
        V.expectRevert(P.UnauthenticatedState.selector);
        calc.advance(b0, ca, first);
    }

    /// Operator-chosen checkpoint: an authenticated-by-the-operator late state needs no history, so it can claim any score.
    function testOperatorChosenCheckpoint() external {
        _setUpHost();
        P.State memory fake = P.genesis(EnvelopeMeta.SEED, false);
        fake.tick = 431_744;
        fake.distanceMm = 129_540_000; // above every reachable survivor distance at that tick
        fake.nextSpawnMm = fake.distanceMm + 100_000;
        fake.nextObstacleId = 7000;
        bytes32 operatorHash = calc.commitment(fake); // self-consistent: the library only checks hash(state) == expected
        P.State memory end = calc.advance(fake, operatorHash, new bytes(256));
        require(end.tick == 432_000 && end.killedBy == 0, "accepted a never-played tick-432000 claim");
        uint32 fakeMetres = P.wholeMetres(end);
        require(fakeMetres > EnvelopeMeta.METRES, "forged claim beats the best genuine run");
        // a genesis-anchored cursor rejects the same state
        bytes32 genesisHash = calc.commitment(P.genesis(EnvelopeMeta.SEED, false));
        V.expectRevert(P.UnauthenticatedState.selector);
        calc.advance(fake, genesisHash, new bytes(256));
        _emit("operatorCheckpoint", string.concat(_j("forgedMetres", fakeMetres), ",", _j("genuineMetres", EnvelopeMeta.METRES), ',"genesisAnchoredRejects":true'));
    }

    /// CR-03: an entry bought just before the 19:30 cutoff cannot finish a legal 2-hour run before close.
    function testLateEntryCannotFitLegalRun() external {
        MockIMD token = _setUpReal();
        V.warp(arcade.entryCutoff(EPOCH_N) - 1);
        uint256 id = _buyEntry(token);
        uint256 bought = block.timestamp;
        uint256 closeIn = arcade.epochEnd(EPOCH_N) - bought;
        V.warp(bought + 7_200); // simulated: a full 432,000-tick run finishes two hours later
        RunVerifier.Score memory s = _score(id, 129_119);
        bytes memory a = _sigScore(s, scoreKey);
        bytes memory b = _sigScore(s, replayKey);
        V.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, a, b);
        _emit("cr03", string.concat(_j("secondsFromLastEntryToClose", closeIn), ",", _j("maxPlayableTicksBeforeClose", closeIn * 60), ",", _j("fullRunTicks", 432_000)));
    }
}
