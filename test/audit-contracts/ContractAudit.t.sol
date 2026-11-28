// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Independent contract-review PoCs for RunVerifier + RunArcade.
// Harness is written from scratch (no import from test/arcade) so this review does not reuse the
// ledger author's fixtures. Tests named test_POC_* PASS when the weakness is REPRODUCED on current code;
// tests named test_REG_* PASS when the original finding's fix holds. A passing PoC is evidence of an
// open finding, never a release pass. See docs/audit/contracts/report.md.
//
// Episode 3 (repair-e3 contracts-retest): the episode-2 PoCs for CR-01 (unpinned verifier) and CR-04
// (seed-commitment reuse) no longer reproduce on src/RunArcade.sol sha256 b345572c… and were converted into
// the negative regressions test_REG_CR01_* / test_REG_CR04_*. Their original bodies are kept verbatim as
// historical evidence in docs/audit/contracts/history/episode-2/ContractAudit.t.sol.txt.

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";

interface AVm {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function chainId(uint256) external;
    function warp(uint256) external;
    function roll(uint256) external;
    function prank(address) external;
    function etch(address, bytes calldata) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function envOr(string calldata, string calldata) external returns (string memory);
    function createSelectFork(string calldata, uint256) external returns (uint256);
}

/// @dev Honest OpenZeppelin-like ERC-20 test double, with two audit-only fault modes.
contract AuditToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    address public blocked; // transfers TO this address revert (models a token-level freeze)
    address public hookTarget; // called during transferFrom (reentrancy probe)
    bytes public hookData;
    bool public hookOk = true;
    bytes4 public hookErr;

    function decimals() external pure returns (uint8) { return 18; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; totalSupply += a; }
    function setBlocked(address b) external { blocked = b; }
    function setHook(address t, bytes calldata d) external { hookTarget = t; hookData = d; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }

    function transfer(address to, uint256 a) external returns (bool) {
        require(to != blocked, "blocked");
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a;
        if (hookTarget != address(0)) {
            (bool ok, bytes memory ret) = hookTarget.call(hookData);
            hookOk = ok;
            hookErr = bytes4(ret);
        }
        _move(f, to, a);
        return true;
    }

    function _move(address f, address t, uint256 a) private { balanceOf[f] -= a; balanceOf[t] += a; }
}

/// @dev A deployer-supplied verifier that accepts everything (malicious-verifier fixture). In episode 2
///      RunArcade accepted it; since CR-01 was fixed the constructor must reject it (VerifierIdentity).
contract PermissiveVerifier {
    function RULES_HASH() external pure returns (bytes32) {
        return 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338;
    }
    function verifyAdmission(RunVerifier.Admission calldata, address, bytes calldata) external pure returns (bool) { return true; }
    function verifyScore(RunVerifier.Score calldata, address, address, bytes calldata, bytes calldata) external pure returns (bool) { return true; }
}

/// @dev Lookalike: the genuine RunVerifier logic with one extra function (different runtime code).
contract ExtendedVerifier is RunVerifier {
    function extra() external pure returns (uint256) { return 1; }
}

abstract contract AuditBase {
    AVm internal constant VM = AVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant IMD = 0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7;
    address internal constant SINK = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;
    bytes32 internal constant RULES = 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338;
    uint256 internal constant E = 1e18;

    // Test-only keys, derived from public labels. Verified to have no code / nonce 0 at the fork block.
    uint256 internal ADM_KEY = uint256(keccak256("contract-review.admission"));
    uint256 internal SCORE_KEY = uint256(keccak256("contract-review.score"));
    uint256 internal REPLAY_KEY = uint256(keccak256("contract-review.replay"));
    uint256 internal ALICE_KEY = uint256(keccak256("contract-review.alice"));
    uint256 internal MALLORY_KEY = uint256(keccak256("contract-review.mallory"));
    uint256 internal BOB_KEY = uint256(keccak256("contract-review.bob"));

    RunVerifier internal verifier;
    RunArcade internal arcade;
    IArcadeToken internal tok;
    address internal alice;
    address internal mallory;
    address internal bob;
    uint256 internal nonceSeq;

    function _initActors() internal {
        alice = VM.addr(ALICE_KEY);
        mallory = VM.addr(MALLORY_KEY);
        bob = VM.addr(BOB_KEY);
    }

    function _deploy() internal {
        verifier = new RunVerifier();
        arcade = new RunArcade(verifier, VM.addr(ADM_KEY), VM.addr(SCORE_KEY), VM.addr(REPLAY_KEY), tok);
    }

    function _adm(address w, uint8 action, uint256 sku, bytes32 commit) internal returns (RunVerifier.Admission memory a) {
        uint256 n = ++nonceSeq;
        a = RunVerifier.Admission(w, action, sku, arcade.currentEpoch(), n, block.timestamp + 300, RULES,
            keccak256("terms"), keccak256("policy"), commit == bytes32(0) ? keccak256(abi.encode("commit", n)) : commit);
    }

    function _sigAdm(RunArcade ledger, RunVerifier.Admission memory a, uint256 key) internal returns (bytes memory) {
        VM.prank(address(ledger));
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, verifier.admissionDigest(a));
        return abi.encodePacked(r, s, v);
    }

    function _approve(address w, uint256 amount) internal virtual;

    function _buyWith(address w, uint8 action, uint256 sku, bytes32 commit) internal returns (uint256) {
        RunVerifier.Admission memory a = _adm(w, action, sku, commit);
        bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
        _approve(w, arcade.priceOf(action));
        VM.prank(w);
        return arcade.purchase(a, sig);
    }

    function _buy(address w, uint8 action, uint256 sku) internal returns (uint256) {
        return _buyWith(w, action, sku, bytes32(0));
    }

    function _score(uint256 id, uint256 meters, bytes32 replayHash) internal view returns (RunVerifier.Score memory s) {
        RunArcade.Entry memory e = arcade.entryOf(id);
        s = RunVerifier.Score(e.wallet, bytes32(id), e.epoch, meters, e.royal, e.seedCommitment, e.rulesHash, replayHash, block.timestamp + 300);
    }

    function _sigScore(RunArcade ledger, RunVerifier.Score memory s, uint256 key) internal returns (bytes memory) {
        VM.prank(address(ledger));
        (uint8 v, bytes32 r, bytes32 sg) = VM.sign(key, verifier.scoreDigest(s));
        return abi.encodePacked(r, sg, v);
    }

    function _submit(uint256 id, uint256 meters, bytes32 replayHash) internal {
        RunVerifier.Score memory s = _score(id, meters, replayHash);
        arcade.submitScore(s, _sigScore(arcade, s, SCORE_KEY), _sigScore(arcade, s, REPLAY_KEY));
    }
}

contract ContractAuditPoC is AuditBase {
    uint256 internal constant EPOCH = 2950; // a Sunday-20:00-UTC week in 2026
    AuditToken internal token;

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + EPOCH * 604_800 + 3_600);
        VM.etch(IMD, type(AuditToken).runtimeCode);
        token = AuditToken(IMD);
        tok = IArcadeToken(IMD);
        _initActors();
        _deploy();
        token.mint(alice, 100 * E);
        token.mint(mallory, 100 * E);
        token.mint(bob, 100 * E);
    }

    function _approve(address w, uint256 amount) internal override {
        VM.prank(w);
        token.approve(address(arcade), amount);
    }

    // ================================================================ OPEN findings (PoCs reproduce)

    /// F-01: the two score signers jointly crown an entry that never played, at the ceiling.
    function test_POC_F01_CollusionArbitraryWinner() public {
        uint256 honest = _buy(alice, 1, 0);
        uint256 fake = _buy(mallory, 1, 0);
        _submit(honest, 4_321, keccak256("genuine replay"));
        // No run, no replay, no seed reveal: the contract only sees two signatures.
        _submit(fake, arcade.MAX_SCORE_METERS(), keccak256("fabricated"));
        RunArcade.Week memory w = arcade.weekOf(EPOCH);
        require(w.bestEntryId == fake, "colluding signers chose the winner");
        uint256 before = token.balanceOf(mallory);
        VM.warp(arcade.epochEnd(EPOCH));
        VM.prank(bob);
        arcade.settle();
        require(token.balanceOf(mallory) == before + w.pot && w.pot == E, "full pot paid to fabricated score");
    }

    /// F-01 variant: at the ceiling, a colluder with an earlier (lower) entry ID beats an honest ceiling run.
    function test_POC_F01_CeilingTieGoesToEarlierColluder() public {
        uint256 fake = _buy(mallory, 1, 0);
        uint256 honest = _buy(alice, 1, 0);
        _submit(honest, arcade.MAX_SCORE_METERS(), keccak256("genuine"));
        _submit(fake, arcade.MAX_SCORE_METERS(), keccak256("fabricated"));
        require(arcade.weekOf(EPOCH).bestEntryId == fake, "colluder wins tie");
    }

    /// F-02: signature withholding. The honest best run is never signed; a lower run wins.
    function test_POC_F02_WithholdingBestScoreLowerWins() public {
        uint256 best = _buy(alice, 1, 0); // played 99,000 m, signers refuse to sign
        uint256 low = _buy(mallory, 1, 0);
        _submit(low, 10, keccak256("low"));
        VM.warp(arcade.epochEnd(EPOCH));
        uint256 before = token.balanceOf(mallory);
        arcade.settle();
        require(token.balanceOf(mallory) == before + E, "lower score paid");
        require(!arcade.entryOf(best).scored, "best run has no on-chain path without signatures");
    }

    /// F-02: withholding every score forces a rollover; signers can repeat this indefinitely.
    function test_POC_F02_WithholdAllForcesRollover() public {
        _buy(alice, 1, 0);
        _buy(bob, 1, 0);
        VM.warp(arcade.epochEnd(EPOCH));
        arcade.settle();
        require(arcade.weekOf(EPOCH + 1).pot == E && arcade.liabilities() == E, "rolled, conserved");
    }

    /// F-02: signatures delivered after close are worthless; delay == withholding.
    function test_POC_F02_LateDeliveredSignaturesRejected() public {
        uint256 id = _buy(alice, 1, 0);
        VM.warp(arcade.epochEnd(EPOCH) - 1);
        RunVerifier.Score memory s = _score(id, 777, keccak256("r"));
        bytes memory a = _sigScore(arcade, s, SCORE_KEY);
        bytes memory b = _sigScore(arcade, s, REPLAY_KEY);
        VM.warp(arcade.epochEnd(EPOCH));
        VM.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, a, b);
    }

    /// CR-03: entries are admitted until 19:30 UTC but a legal run lasts up to 7,200 s; the contract
    /// itself does not stop an admission whose full run cannot be scored before 20:00 UTC.
    function test_POC_CR03_LateEntryFullRunCannotBeScored() public {
        VM.warp(arcade.entryCutoff(EPOCH) - 1);
        uint256 id = _buy(alice, 1, 0);
        uint256 maxRunSeconds = arcade.RUNTIME_TICK_CAP() / arcade.ENGINE_TICKS_PER_SECOND();
        require(maxRunSeconds == 7_200 && arcade.WEEK() - arcade.ENTRY_CUTOFF_OFFSET() == 1_800, "windows");
        VM.warp(arcade.entryCutoff(EPOCH) - 1 + maxRunSeconds);
        RunVerifier.Score memory s = _score(id, 50_000, keccak256("long run"));
        bytes memory a = _sigScore(arcade, s, SCORE_KEY);
        bytes memory b = _sigScore(arcade, s, REPLAY_KEY);
        VM.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, a, b);
    }

    /// F-03 (residual seed-opening exploit): the ledger never receives or checks a seed opening. A score
    /// whose replay hash commits to nothing, for a course whose seed was never revealed anywhere on-chain,
    /// is accepted. Course secrecy and opening correctness rest entirely on the off-chain signers.
    function test_POC_F03_SeedOpeningNeverCheckedOnChain() public {
        bytes32 c = keccak256(abi.encode("seed known to the admission operator", uint256(1)));
        uint256 id = _buyWith(mallory, 1, 0, c);
        _submit(id, 99_999, bytes32(0)); // zero replay hash, no opening, no evidence
        RunArcade.Entry memory e = arcade.entryOf(id);
        require(e.scored && e.seedCommitment == c && arcade.weekOf(EPOCH).bestEntryId == id, "unopened seed scored");
    }

    /// F-03 / CR-04 residual: the commitment is unique on-chain, but the secret under it is not. The
    /// admission operator can re-salt the same known seed for any number of entries; the ledger cannot tell.
    function test_POC_F03_ResaltedKnownSeedAccepted() public {
        bytes32 secret = keccak256("leaked course seed");
        uint256 a = _buyWith(mallory, 1, 0, keccak256(abi.encode(secret, uint256(1))));
        uint256 b = _buyWith(mallory, 1, 0, keccak256(abi.encode(secret, uint256(2))));
        require(arcade.entryOf(a).seedCommitment != arcade.entryOf(b).seedCommitment && b == a + 1, "re-salted secret admitted twice");
    }

    /// CR-05: a payout that reverts blocks this and every later week (strictly sequential settlement).
    function test_POC_CR05_RevertingPayoutFreezesAllLaterWeeks() public {
        uint256 id = _buy(mallory, 1, 0);
        _submit(id, 5, keccak256("r"));
        token.setBlocked(mallory);
        VM.warp(arcade.epochEnd(EPOCH + 3));
        VM.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == EPOCH, "queue stuck at frozen week");
    }

    /// CR-06: the developer wallet may buy entries and win the jackpot (disclosure item).
    function test_POC_CR06_DeveloperMayWin() public {
        token.mint(DEV, 10 * E);
        uint256 id = _buy(DEV, 1, 0);
        _submit(id, 1, keccak256("dev"));
        require(arcade.weekOf(EPOCH).bestEntryId == id, "dev entry eligible");
    }

    // ================================================================ regressions (fixes hold)

    /// F-00 / F-09: roles must be distinct; the admission key and a single score key cannot finalize a score.
    function test_REG_F00_F09_RoleSeparation() public {
        address adm = VM.addr(ADM_KEY);
        address sc = VM.addr(SCORE_KEY);
        VM.expectRevert(RunArcade.InvalidRoles.selector);
        new RunArcade(verifier, adm, adm, VM.addr(REPLAY_KEY), tok);
        VM.expectRevert(RunArcade.InvalidRoles.selector);
        new RunArcade(verifier, adm, sc, sc, tok);
        VM.expectRevert(RunArcade.InvalidRoles.selector);
        new RunArcade(verifier, adm, sc, DEV, tok);
        VM.expectRevert(RunArcade.InvalidRoles.selector);
        new RunArcade(verifier, adm, sc, address(this), tok); // contract signer
        uint256 id = _buy(alice, 1, 0);
        RunVerifier.Score memory s = _score(id, 9, keccak256("r"));
        // Episode-3 harness repair: signatures are computed BEFORE expectRevert. Building them inline made
        // the scoreDigest staticcall the "next call", so the episode-2 run never exercised these checks.
        bytes memory sa = _sigScore(arcade, s, SCORE_KEY);
        bytes memory sAdm = _sigScore(arcade, s, ADM_KEY);
        bytes memory sRep = _sigScore(arcade, s, REPLAY_KEY);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, sa, sa); // same key twice
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, sAdm, sRep); // admission key cannot stand in for the score authority
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, sRep, sa); // swapped order
        arcade.submitScore(s, sa, sRep); // the correct pair is accepted (the checks above are not vacuous)
        require(arcade.entryOf(id).scored, "scored with both independent keys");
    }

    /// F-04: EIP-712 domain binds chain ID and the calling ledger.
    function test_REG_F04_DomainSeparation() public {
        RunArcade other = new RunArcade(verifier, VM.addr(ADM_KEY), VM.addr(SCORE_KEY), VM.addr(REPLAY_KEY), tok);
        RunVerifier.Admission memory a = _adm(alice, 1, 0, bytes32(0));
        bytes memory sigOther = _sigAdm(other, a, ADM_KEY);
        _approve(alice, E);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, sigOther);
        bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
        VM.chainId(11_155_111);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, sig);
        VM.chainId(1);
        VM.prank(alice);
        arcade.purchase(a, sig);
    }

    /// F-04: high-s malleated signatures and bad v are rejected.
    function test_REG_F04_Malleability() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0, bytes32(0));
        bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
        bytes32 r; bytes32 s; uint8 v;
        assembly { r := mload(add(sig, 32)) s := mload(add(sig, 64)) v := byte(0, mload(add(sig, 96))) }
        uint256 n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
        bytes memory mal = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        _approve(alice, E);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, mal);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, abi.encodePacked(r, s, uint8(0)));
    }

    /// F-08: admissions and scores are single use; a nonce is consumed by every action type.
    function test_REG_F08_SingleUse() public {
        RunVerifier.Admission memory a = _adm(alice, 2, 3, bytes32(0));
        bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
        _approve(alice, 5 * E);
        VM.prank(alice);
        arcade.purchase(a, sig);
        _approve(alice, 5 * E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.NonceUsed.selector);
        arcade.purchase(a, sig);
        RunVerifier.Admission memory e = _adm(alice, 1, 3, bytes32(0));
        e.nonce = a.nonce;
        bytes memory sigE = _sigAdm(arcade, e, ADM_KEY);
        _approve(alice, E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.NonceUsed.selector);
        arcade.purchase(e, sigE);
        uint256 id = _buy(alice, 1, 3);
        _submit(id, 50, keccak256("a"));
        RunVerifier.Score memory s2 = _score(id, 60, keccak256("b"));
        bytes memory x = _sigScore(arcade, s2, SCORE_KEY);
        bytes memory y = _sigScore(arcade, s2, REPLAY_KEY);
        VM.expectRevert(RunArcade.AlreadyScored.selector);
        arcade.submitScore(s2, x, y);
        // Relay by a third party cannot redirect: msg.sender must equal the admission wallet.
        RunVerifier.Admission memory f = _adm(alice, 1, 0, bytes32(0));
        bytes memory sigF = _sigAdm(arcade, f, ADM_KEY);
        VM.prank(mallory);
        VM.expectRevert(RunArcade.NotWallet.selector);
        arcade.purchase(f, sigF);
    }

    /// F-03: rules hash, seed commitment, wallet, epoch, Royal flag and score bound are enforced.
    function test_REG_F03_SeedRulesAndBounds() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0, bytes32(0));
        a.rulesHash = keccak256("other rules");
        bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
        _approve(alice, E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.RulesHashMismatch.selector);
        arcade.purchase(a, sig);
        uint256 id = _buy(alice, 1, 0);
        RunVerifier.Score memory s = _score(id, 10, keccak256("r"));
        s.seedCommitment = keccak256("other seed");
        _expectScoreMismatch(s);
        s = _score(id, 10, keccak256("r"));
        s.wallet = mallory;
        _expectScoreMismatch(s);
        s = _score(id, 10, keccak256("r"));
        s.royal = true;
        _expectScoreMismatch(s);
        s = _score(id, 10, keccak256("r"));
        s.rulesHash = keccak256("x");
        _expectScoreMismatch(s);
        s = _score(id, arcade.MAX_SCORE_METERS() + 1, keccak256("r"));
        bytes memory x = _sigScore(arcade, s, SCORE_KEY);
        bytes memory y = _sigScore(arcade, s, REPLAY_KEY);
        VM.expectRevert(RunArcade.ScoreTooHigh.selector);
        arcade.submitScore(s, x, y);
        require(arcade.MAX_SCORE_METERS() == 129_600, "ceiling");
    }

    function _expectScoreMismatch(RunVerifier.Score memory s) internal {
        bytes memory x = _sigScore(arcade, s, SCORE_KEY);
        bytes memory y = _sigScore(arcade, s, REPLAY_KEY);
        VM.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(s, x, y);
    }

    /// F-05/F-06/F-07/F-11: exact 1/5/10 prices, 50/25/25, sink transfer, totalSupply unchanged.
    function test_REG_F05_F07_F11_EconomicsAndSink() public {
        uint8[3] memory actions = [uint8(2), uint8(3), uint8(1)];
        uint256[3] memory skus = [uint256(20), uint256(21), uint256(20)];
        uint256[3] memory prices = [5 * E, 10 * E, E];
        for (uint256 i; i < 3; ++i) {
            uint256 l0 = token.balanceOf(address(arcade));
            uint256 s0 = token.balanceOf(SINK);
            uint256 d0 = token.balanceOf(DEV);
            uint256 b0 = token.balanceOf(bob);
            uint256 sup = token.totalSupply();
            require(arcade.priceOf(actions[i]) == prices[i], "price");
            _buy(bob, actions[i], skus[i]);
            require(token.balanceOf(address(arcade)) == l0 + prices[i] / 2, "50% pot");
            require(token.balanceOf(SINK) == s0 + prices[i] / 4, "25% sink");
            require(token.balanceOf(DEV) == d0 + prices[i] / 4, "25% dev");
            require(token.balanceOf(bob) == b0 - prices[i], "payer");
            require(token.totalSupply() == sup, "totalSupply unchanged by sink transfer");
        }
        require(arcade.weekOf(EPOCH).pot == 8 * E && arcade.liabilities() == 8 * E, "pot");
        require(arcade.ownsSkin(bob, 20) && arcade.entryOf(1).royal, "inventory");
    }

    /// F-10: Royal persists for the purchase week only, does not stack, and is snapshotted per entry.
    function test_REG_F10_RoyalPersistenceAndExpiry() public {
        uint256 before = _buy(alice, 1, 0);
        _buy(alice, 3, 21);
        uint256 during = _buy(alice, 1, 0);
        require(!arcade.entryOf(before).royal && arcade.entryOf(during).royal, "snapshot");
        RunVerifier.Admission memory a = _adm(alice, 3, 21, bytes32(0));
        bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
        _approve(alice, 10 * E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.RoyalActive.selector);
        arcade.purchase(a, sig);
        VM.warp(arcade.entryCutoff(EPOCH));
        require(arcade.royalActive(alice), "active until week end");
        VM.warp(arcade.epochEnd(EPOCH));
        require(!arcade.royalActive(alice), "expires at Sunday 20:00 UTC");
        uint256 next = _buy(alice, 1, 0);
        require(!arcade.entryOf(next).royal, "no carry-over");
    }

    /// F-13: UTC cutoffs, inclusive/exclusive boundaries, ties and multi-week rollovers.
    function test_REG_F13_CutoffsTiesRollover() public {
        require(arcade.epochStart(EPOCH) % 604_800 == 331_200 && (arcade.epochStart(EPOCH) / 86_400 + 4) % 7 == 0, "Sunday 20:00 UTC");
        uint256 a = _buy(alice, 1, 0);
        uint256 b = _buy(bob, 1, 0);
        _submit(b, 70, keccak256("b"));
        _submit(a, 70, keccak256("a"));
        require(arcade.weekOf(EPOCH).bestEntryId == a, "lower id wins tie regardless of order");
        VM.warp(arcade.entryCutoff(EPOCH));
        RunVerifier.Admission memory late = _adm(alice, 1, 0, bytes32(0));
        bytes memory sig = _sigAdm(arcade, late, ADM_KEY);
        _approve(alice, E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.EntriesClosed.selector);
        arcade.purchase(late, sig);
        _buy(bob, 2, 9); // skins until week close
        VM.warp(arcade.epochEnd(EPOCH) - 1);
        VM.expectRevert(RunArcade.WeekOpen.selector);
        arcade.settle();
        VM.warp(arcade.epochEnd(EPOCH));
        arcade.settle();
        // EPOCH+1: entries but no score; EPOCH+2: empty; EPOCH+3: winner takes everything rolled.
        _buy(alice, 1, 0);
        VM.warp(arcade.epochStart(EPOCH + 3) + 10);
        uint256 w = _buy(mallory, 1, 0);
        _submit(w, 3, keccak256("w"));
        VM.warp(arcade.epochEnd(EPOCH + 3));
        arcade.settle();
        arcade.settle();
        require(arcade.weekOf(EPOCH + 3).pot == E, "rolled forward");
        uint256 m0 = token.balanceOf(mallory);
        arcade.settle();
        require(token.balanceOf(mallory) == m0 + E && arcade.liabilities() == 0, "rollover paid in full");
        require(token.balanceOf(address(arcade)) == 0, "no stranded funds");
    }

    /// F-14: settlement is permissionless, pays the recorded winner (never the caller), once.
    function test_REG_F14_PermissionlessSettlement() public {
        uint256 id = _buy(alice, 1, 0);
        _submit(id, 1, keccak256("a"));
        VM.warp(arcade.epochEnd(EPOCH));
        uint256 a0 = token.balanceOf(alice);
        uint256 c0 = token.balanceOf(mallory);
        VM.prank(mallory);
        require(arcade.settle() == EPOCH, "epoch");
        require(token.balanceOf(alice) == a0 + E / 2 && token.balanceOf(mallory) == c0, "winner paid, caller not");
        VM.prank(mallory);
        VM.expectRevert(RunArcade.WeekOpen.selector);
        arcade.settle();
    }

    /// F-14: no admin, owner, withdrawal, price, winner or grant surface responds.
    function test_REG_F14_NoAdminSurface() public {
        string[14] memory sigs = [
            "owner()", "withdraw()", "withdraw(uint256)", "withdraw(address,uint256)", "rescue(address,uint256)",
            "transferOwnership(address)", "setPrice(uint8,uint256)", "setWinner(uint256,uint256)", "pause()",
            "grantSkin(address,uint256)", "grantRoyal(address)", "setDeveloper(address)", "upgradeTo(address)",
            "sweep(address)"
        ];
        for (uint256 i; i < sigs.length; ++i) {
            (bool ok,) = address(arcade).call(abi.encodeWithSignature(sigs[i]));
            require(!ok, sigs[i]);
        }
    }

    /// F-12/F-15: liabilities conservation including donations; reentrancy from the token is blocked.
    function test_REG_F12_F15_LiabilitiesAndReentrancy() public {
        _buy(alice, 1, 0);
        token.mint(address(arcade), 3 * E); // direct donation
        require(arcade.liabilities() == E / 2, "donation not yet liability");
        VM.prank(bob);
        require(arcade.absorbDonations() == 3 * E, "absorbed");
        require(token.balanceOf(address(arcade)) == arcade.liabilities(), "balance == liabilities");
        token.setHook(address(arcade), abi.encodeCall(RunArcade.settle, ()));
        _buy(bob, 1, 0);
        require(!token.hookOk() && token.hookErr() == RunArcade.Reentrancy.selector, "reentrancy blocked");
        token.setHook(address(arcade), abi.encodeCall(RunArcade.absorbDonations, ()));
        _buy(bob, 2, 4);
        require(!token.hookOk() && token.hookErr() == RunArcade.Reentrancy.selector, "reentrancy blocked 2");
        token.setHook(address(0), "");
        require(token.balanceOf(address(arcade)) == arcade.liabilities(), "conserved");
    }

    /// CR-01 regression (was test_POC_CR01_UnpinnedVerifierAcceptsUnsignedScores): every malicious or
    /// lookalike verifier is rejected at construction; only the exact RunVerifier runtime is accepted.
    function test_REG_CR01_MaliciousVerifierRejected() public {
        address adm = VM.addr(ADM_KEY);
        address sc = VM.addr(SCORE_KEY);
        address rp = VM.addr(REPLAY_KEY);
        PermissiveVerifier pv = new PermissiveVerifier();
        VM.expectRevert(RunArcade.VerifierIdentity.selector);
        new RunArcade(RunVerifier(address(pv)), adm, sc, rp, tok);
        ExtendedVerifier ev = new ExtendedVerifier(); // genuine logic + one extra function: different code
        VM.expectRevert(RunArcade.VerifierIdentity.selector);
        new RunArcade(RunVerifier(address(ev)), adm, sc, rp, tok);
        address etched = address(uint160(uint256(keccak256("contract-review.etched-verifier"))));
        VM.etch(etched, type(PermissiveVerifier).runtimeCode);
        VM.expectRevert(RunArcade.VerifierIdentity.selector);
        new RunArcade(RunVerifier(etched), adm, sc, rp, tok);
        VM.expectRevert(); // no code at all
        new RunArcade(RunVerifier(address(uint160(uint256(keccak256("contract-review.empty"))))), adm, sc, rp, tok);
        // A second genuine (stateless) copy is accepted; identity is code, not address.
        RunArcade ok = new RunArcade(new RunVerifier(), adm, sc, rp, tok);
        require(address(ok.VERIFIER()).codehash == keccak256(type(RunVerifier).runtimeCode), "genuine accepted");
        require(address(arcade.VERIFIER()).codehash == address(verifier).codehash, "suite ledger pinned");
        // And unsigned admissions are refused by the genuine verifier.
        RunVerifier.Admission memory a = _adm(mallory, 1, 0, bytes32(0));
        _approve(mallory, E);
        VM.prank(mallory);
        VM.expectRevert();
        arcade.purchase(a, "");
    }

    /// CR-04 regression (was test_POC_CR04_SeedCommitmentReuseAccepted): a repeated entry commitment is
    /// rejected for any wallet and any later week, atomically (no nonce, balance or entry ID consumed).
    function test_REG_CR04_RepeatedCommitmentRejected() public {
        bytes32 c = keccak256("reused commitment");
        uint256 first = _buyWith(alice, 1, 0, c);
        require(arcade.seedCommitmentUsed(c) && arcade.entryOf(first).seedCommitment == c, "recorded");
        address[2] memory who = [alice, mallory];
        for (uint256 k; k < 2; ++k) {
            if (k == 1) VM.warp(arcade.epochStart(EPOCH + 1) + 10);
            RunVerifier.Admission memory a = _adm(who[k], 1, 0, c);
            bytes memory sig = _sigAdm(arcade, a, ADM_KEY);
            _approve(who[k], E);
            uint256 bal = token.balanceOf(who[k]);
            uint256 last = arcade.lastEntryId();
            uint256 liab = arcade.liabilities();
            VM.prank(who[k]);
            VM.expectRevert(RunArcade.SeedCommitmentUsed.selector);
            arcade.purchase(a, sig);
            require(!arcade.nonceUsed(who[k], a.nonce), "nonce not consumed");
            require(token.balanceOf(who[k]) == bal && arcade.lastEntryId() == last && arcade.liabilities() == liab, "atomic");
        }
    }

    /// Fuzz: arbitrary purchase/score interleavings never strand or create liabilities.
    function testFuzz_REG_Conservation(uint256 seed) public {
        uint256 total;
        for (uint256 i; i < 6; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            address w = r % 3 == 0 ? alice : (r % 3 == 1 ? bob : mallory);
            uint256 id = _buy(w, 1, 0);
            total += E / 2;
            if (r & 8 != 0) _submit(id, (r >> 8) % 129_601, bytes32(r));
        }
        require(arcade.liabilities() == total && token.balanceOf(address(arcade)) == total, "liabilities");
        VM.warp(arcade.epochEnd(EPOCH));
        arcade.settle();
        uint256 left = arcade.weekOf(EPOCH).bestEntryId == 0 ? total : 0;
        require(arcade.liabilities() == left && token.balanceOf(address(arcade)) == left, "settled");
    }
}

/// @dev Stateful handler for the economic/admin invariant suite. Every token movement it can cause goes
///      through RunArcade; ghosts record what the ledger was paid so splits can be checked exactly.
contract AuditHandler is AuditBase {
    AuditToken internal token;
    address[3] internal actors;
    uint256 public paidIn;
    uint256 public donated;
    uint256 public sink0;
    uint256 public dev0;
    uint256 public calls;

    constructor(RunVerifier v, RunArcade a, AuditToken t) {
        verifier = v;
        arcade = a;
        token = t;
        tok = IArcadeToken(address(t));
        _initActors();
        actors = [alice, bob, mallory];
        sink0 = t.balanceOf(SINK);
        dev0 = t.balanceOf(DEV);
    }

    function _approve(address w, uint256 amount) internal override {
        VM.prank(w);
        token.approve(address(arcade), amount);
    }

    function _pay(address w, uint8 action, uint256 sku) internal {
        uint256 price = arcade.priceOf(action);
        if (token.balanceOf(w) < price) return;
        _buy(w, action, sku);
        paidIn += price;
    }

    function buyEntry(uint256 who) external { calls++; _pay(actors[who % 3], 1, 0); }
    function buySkin(uint256 who, uint256 sku) external { calls++; _pay(actors[who % 3], 2, 1 + sku % 20); }
    function buyRoyal(uint256 who) external { calls++; _pay(actors[who % 3], 3, 21); }

    function score(uint256 seed, uint256 meters) external {
        calls++;
        uint256 last = arcade.lastEntryId();
        if (last == 0) return;
        uint256 id = 1 + seed % last;
        RunArcade.Entry memory e = arcade.entryOf(id);
        if (e.scored || block.timestamp >= arcade.epochEnd(e.epoch)) return;
        _submit(id, meters % (arcade.MAX_SCORE_METERS() + 1), bytes32(seed));
    }

    function donate(uint256 amount) external {
        calls++;
        amount = amount % (3 * E);
        token.mint(address(arcade), amount);
        donated += amount;
    }

    function absorb() external { calls++; arcade.absorbDonations(); }

    function elapse(uint256 dt) external {
        calls++;
        VM.warp(block.timestamp + dt % 2 days);
    }

    function settleOne() external {
        calls++;
        uint256 h0 = token.balanceOf(address(this));
        try arcade.settle() {} catch {}
        require(token.balanceOf(address(this)) == h0, "caller never paid");
    }

    function players() external view returns (uint256 s) {
        for (uint256 i; i < 3; ++i) s += token.balanceOf(actors[i]);
    }
}

/// @notice Offline invariant suite: conservation, exact 50/25/25 split, supply unchanged by the sink,
///         liabilities fully backed, and no path that pays a non-player (no admin withdrawal exists).
contract ContractAuditInvariant {
    AVm internal constant VM = AVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant IMD = 0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7;
    address internal constant SINK = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;
    AuditToken internal token;
    RunArcade internal arcade;
    AuditHandler internal handler;
    uint256 internal supply0;
    uint256 internal players0;

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + 2950 * 604_800 + 3_600);
        VM.etch(IMD, type(AuditToken).runtimeCode);
        token = AuditToken(IMD);
        RunVerifier v = new RunVerifier();
        arcade = new RunArcade(v, VM.addr(uint256(keccak256("contract-review.admission"))),
            VM.addr(uint256(keccak256("contract-review.score"))), VM.addr(uint256(keccak256("contract-review.replay"))), IArcadeToken(IMD));
        handler = new AuditHandler(v, arcade, token);
        token.mint(VM.addr(uint256(keccak256("contract-review.alice"))), 200e18);
        token.mint(VM.addr(uint256(keccak256("contract-review.bob"))), 200e18);
        token.mint(VM.addr(uint256(keccak256("contract-review.mallory"))), 200e18);
        supply0 = token.totalSupply();
        players0 = handler.players();
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(handler);
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    function invariant_SplitExact() public view {
        require((token.balanceOf(SINK) - handler.sink0()) * 4 == handler.paidIn(), "sink != 25%");
        require((token.balanceOf(DEV) - handler.dev0()) * 4 == handler.paidIn(), "developer != 25%");
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    function invariant_BackedAndConserved() public view {
        uint256 bal = token.balanceOf(address(arcade));
        require(bal >= arcade.liabilities(), "liabilities unbacked");
        require(token.totalSupply() == supply0 + handler.donated(), "supply changed by ledger or sink");
        // Every token is with a player, the ledger, the sink or the developer: nobody else is ever paid.
        require(handler.players() + bal + (token.balanceOf(SINK) - handler.sink0()) + (token.balanceOf(DEV) - handler.dev0())
            == players0 + handler.donated(), "value escaped to a non-player");
        require(token.balanceOf(address(handler)) == 0, "caller/handler paid");
    }
}

/// @notice Real-IMD fork PoC. Fails (never skips) without IMD_FORK_RPC; check.mjs never runs it.
contract ContractAuditForkTest is AuditBase {
    uint256 internal constant PINNED_BLOCK = 26_511_406;
    bytes32 internal constant IMD_RUNTIME_CODEHASH = 0x79a1ae149d27d4aae006d4dd75cb834222c9623799bbf34359428aaf66fec3bf;
    address internal constant HOLDER = 0x4e0fA57Bde726079356537E2F34d671E9F41ADbc;
    error ForkRpcRequired();
    event log_named_uint(string key, uint256 val);
    event log_named_address(string key, address val);
    event log_named_bytes32(string key, bytes32 val);

    function _approve(address w, uint256 amount) internal override {
        VM.prank(w);
        (bool ok, bytes memory ret) = IMD.call(abi.encodeWithSignature("approve(address,uint256)", address(arcade), amount));
        require(ok && abi.decode(ret, (bool)), "approve");
    }

    function _log(string memory tag) internal {
        emit log_named_uint(string.concat(tag, ".ledger"), tok.balanceOf(address(arcade)));
        emit log_named_uint(string.concat(tag, ".sink"), tok.balanceOf(SINK));
        emit log_named_uint(string.concat(tag, ".developer"), tok.balanceOf(DEV));
        emit log_named_uint(string.concat(tag, ".mallory"), tok.balanceOf(mallory));
        emit log_named_uint(string.concat(tag, ".totalSupply"), tok.totalSupply());
    }

    function testFork_POC_RealIMD_PurchasesCollusionSettlement() public {
        string memory rpc = VM.envOr("IMD_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) revert ForkRpcRequired();
        VM.createSelectFork(rpc, PINNED_BLOCK);
        require(block.chainid == 1 && block.number == PINNED_BLOCK && IMD.codehash == IMD_RUNTIME_CODEHASH, "fork identity");
        emit log_named_uint("fork.block", block.number);
        emit log_named_bytes32("fork.blockhash(n-1)", blockhash(block.number - 1));
        emit log_named_uint("fork.timestamp", block.timestamp);
        tok = IArcadeToken(IMD);
        _initActors();
        require(VM.addr(ADM_KEY).code.length == 0 && VM.addr(SCORE_KEY).code.length == 0 && VM.addr(REPLAY_KEY).code.length == 0, "signers are code-free EOAs");
        // CR-02 evidence: the well-known keys used by the episode-2 landed fork test carry EIP-7702
        // delegation code at this block; the label-derived keys used here (and now in test/arcade) do not.
        emit log_named_uint("cr02.addr(0xA11CE).codeLength", VM.addr(0xA11CE).code.length);
        emit log_named_uint("cr02.addr(0xB0B).codeLength", VM.addr(0xB0B).code.length);
        emit log_named_uint("cr02.labelKeys.codeLength", VM.addr(ADM_KEY).code.length + VM.addr(SCORE_KEY).code.length + VM.addr(REPLAY_KEY).code.length);
        _deploy();
        emit log_named_address("arcade", address(arcade));
        // CR-01 on the real chain state: a permissive verifier cannot back a ledger for real IMD.
        PermissiveVerifier pv = new PermissiveVerifier();
        VM.expectRevert(RunArcade.VerifierIdentity.selector);
        new RunArcade(RunVerifier(address(pv)), VM.addr(ADM_KEY), VM.addr(SCORE_KEY), VM.addr(REPLAY_KEY), tok);
        emit log_named_uint("cr01.permissiveVerifierRejected", 1);
        uint256 epoch = arcade.currentEpoch();
        VM.prank(HOLDER);
        require(tok.transfer(alice, 16 * E), "fund alice");
        VM.prank(HOLDER);
        require(tok.transfer(mallory, E), "fund mallory");
        uint256 supply0 = tok.totalSupply();
        uint256 sink0 = tok.balanceOf(SINK);
        uint256 dev0 = tok.balanceOf(DEV);
        _log("start");
        _buy(alice, 2, 7);
        _buy(alice, 3, 21);
        uint256 honest = _buy(alice, 1, 7);
        uint256 fake = _buy(mallory, 1, 0);
        _log("afterPurchases");
        require(tok.balanceOf(SINK) == sink0 + 4 * E + E / 4, "sink +25% of 17 IMD");
        require(tok.balanceOf(DEV) == dev0 + 4 * E + E / 4, "dev +25% of 17 IMD");
        require(tok.totalSupply() == supply0, "totalSupply unchanged");
        require(arcade.weekOf(epoch).pot == 8 * E + E / 2 && arcade.entryOf(honest).royal, "pot and Royal");
        _submit(honest, 12_345, keccak256("genuine"));
        _submit(fake, arcade.MAX_SCORE_METERS(), keccak256("fabricated"));
        require(arcade.weekOf(epoch).bestEntryId == fake, "colluding signers chose winner on real IMD");
        VM.warp(arcade.epochEnd(epoch));
        uint256 m0 = tok.balanceOf(mallory);
        VM.prank(bob);
        arcade.settle();
        _log("afterSettle");
        require(tok.balanceOf(mallory) == m0 + 8 * E + E / 2 && arcade.liabilities() == 0, "fabricated score paid full pot");
        require(tok.totalSupply() == supply0 && tok.balanceOf(address(arcade)) == 0, "supply and ledger");
    }
}
