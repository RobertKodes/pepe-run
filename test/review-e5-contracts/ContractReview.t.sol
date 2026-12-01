// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Independent E5 contract review suite. Self-contained: it shares no harness with earlier audit
// targets, so earlier labels are re-derived here rather than inherited. Fixture evidence only
// (local EVM, mock IMD); fork and live evidence are reviewed separately in report.json.

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";

interface RVm {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function warp(uint256) external;
    function roll(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
}

/// @dev 18-decimal ERC-20 with fault injection: blocked recipients, false returns, short credit,
///      supply drift and a one-shot reentrant hook that records the inner call outcome.
contract ReviewToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    mapping(address => bool) public blocked; // transfer to this recipient reverts
    mapping(address => bool) public shortCredit; // recipient credited 1 wei less
    bool public returnFalse;

    address public hookTarget;
    bytes public hookData;
    bool public hookRan;
    bool public hookOk;
    bytes public hookRet;

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
        totalSupply += a;
    }

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function setShortCredit(address a, bool b) external {
        shortCredit[a] = b;
    }

    function setReturnFalse(bool b) external {
        returnFalse = b;
    }

    function arm(address t, bytes calldata d) external {
        hookTarget = t;
        hookData = d;
        hookRan = false;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        _hook();
        if (blocked[to]) revert("blocked");
        _move(msg.sender, to, a);
        return !returnFalse;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        _hook();
        uint256 al = allowance[f][msg.sender];
        require(al >= a, "allowance");
        allowance[f][msg.sender] = al - a;
        _move(f, to, a);
        return !returnFalse;
    }

    function _move(address f, address t, uint256 a) private {
        require(balanceOf[f] >= a, "balance");
        balanceOf[f] -= a;
        if (shortCredit[t]) {
            balanceOf[t] += a - 1;
            balanceOf[address(0xB0B)] += 1;
        } else {
            balanceOf[t] += a;
        }
    }

    function _hook() private {
        if (hookTarget == address(0)) return;
        address t = hookTarget;
        hookTarget = address(0);
        (hookOk, hookRet) = t.call(hookData);
        hookRan = true;
    }
}

/// @dev Same ABI and rules hash as RunVerifier but accepts everything.
contract LookalikeVerifier {
    bytes32 public constant RULES_HASH = 0x03d583e05852638fe1a82e4d5986b6676be97f0368b9abc71a51978e1e0858e0;

    function verifyAdmission(RunVerifier.Admission calldata, address, bytes calldata) external pure returns (bool) {
        return true;
    }

    function verifyScore(RunVerifier.Score calldata, address, address, bytes calldata, bytes calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}

contract CodeSigner {}

contract ContractReviewTest {
    RVm internal constant vm = RVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant ADM_KEY = 0xA11CE;
    uint256 internal constant SCORE_KEY = 0x5C0BE;
    uint256 internal constant REPLAY_KEY = 0x2E91A;
    uint256 internal constant OTHER_KEY = 0xBADBAD;
    uint256 internal constant UNIT = 1e18;
    // Inside an ordinary week (Thursday 2026-11-26), far from the Sunday close.
    uint256 internal constant T0 = 1_795_910_615;

    address internal constant SINK = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;

    ReviewToken internal imd;
    RunVerifier internal verifier;
    RunArcade internal arcade;
    address internal adm;
    address internal scorer;
    address internal replayer;
    address internal alice = address(0xA1);
    address internal bob = address(0xB2);
    address internal carol = address(0xC3);
    uint256 internal nonceCounter = 1;

    function setUp() public {
        vm.warp(T0);
        vm.roll(1000);
        adm = vm.addr(ADM_KEY);
        scorer = vm.addr(SCORE_KEY);
        replayer = vm.addr(REPLAY_KEY);
        imd = new ReviewToken();
        verifier = new RunVerifier();
        arcade = new RunArcade(verifier, address(this), IArcadeToken(address(imd)));
        arcade.configureRoles(adm, scorer, replayer);
        address[3] memory ps = [alice, bob, carol];
        for (uint256 i; i < 3; i++) {
            imd.mint(ps[i], 1_000 * UNIT);
        }
    }

    // ------------------------------------------------------------------ helpers
    function _eq(uint256 a, uint256 b, string memory m) internal pure {
        require(a == b, m);
    }

    function _adm(address w, uint8 action, uint256 sku) internal returns (RunVerifier.Admission memory a) {
        uint256 n = nonceCounter++;
        a = RunVerifier.Admission({
            wallet: w,
            action: action,
            sku: sku,
            epoch: arcade.currentEpoch(),
            nonce: n,
            expiry: block.timestamp + 600,
            rulesHash: arcade.RULES_HASH(),
            termsHash: keccak256("terms"),
            policyHash: keccak256("policy"),
            seedCommitment: keccak256(abi.encode("seed", w, n))
        });
    }

    function _sig(uint256 key, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signAdm(RunVerifier.Admission memory a) internal returns (bytes memory) {
        vm.prank(address(arcade));
        bytes32 d = verifier.admissionDigest(a);
        return _sig(ADM_KEY, d);
    }

    function _buy(address w, uint8 action, uint256 sku) internal returns (uint256 id) {
        RunVerifier.Admission memory a = _adm(w, action, sku);
        bytes memory sig = _signAdm(a);
        uint256 price = arcade.priceOf(action);
        vm.startPrank(w);
        imd.approve(address(arcade), price);
        id = arcade.purchase(a, sig);
        vm.stopPrank();
    }

    function _score(uint256 id, uint256 meters) internal view returns (RunVerifier.Score memory s) {
        RunArcade.Entry memory e = arcade.entryOf(id);
        s = RunVerifier.Score({
            wallet: e.wallet,
            sessionId: bytes32(id),
            epoch: e.epoch,
            distanceMeters: meters,
            royal: e.royal,
            seedCommitment: e.seedCommitment,
            rulesHash: e.rulesHash,
            replayHash: keccak256(abi.encode("replay", id, meters)),
            expiry: block.timestamp + 600
        });
    }

    function _signScore(RunVerifier.Score memory s, uint256 key) internal returns (bytes memory) {
        vm.prank(address(arcade));
        bytes32 d = verifier.scoreDigest(s);
        return _sig(key, d);
    }

    function _submit(uint256 id, uint256 meters) internal {
        RunVerifier.Score memory s = _score(id, meters);
        arcade.submitScore(s, _signScore(s, SCORE_KEY), _signScore(s, REPLAY_KEY));
    }

    function _toEnd(uint256 epoch) internal {
        vm.warp(arcade.epochEnd(epoch));
    }

    /// liabilities == sum(unsettled pots) + sum(unpaid of known wallets) == balance - unabsorbed donations
    function _conserved(uint256 donations) internal view {
        uint256 pots;
        uint256 cur = arcade.currentEpoch();
        for (uint256 e = arcade.nextUnsettledEpoch(); e <= cur + 1; e++) {
            pots += arcade.weekOf(e).pot;
        }
        uint256 unpaidSum = arcade.unpaid(alice) + arcade.unpaid(bob) + arcade.unpaid(carol);
        _eq(arcade.liabilities(), pots + unpaidSum, "liabilities != pots + unpaid");
        _eq(imd.balanceOf(address(arcade)), arcade.liabilities() + donations, "balance != liabilities + donations");
    }

    // ------------------------------------------------------------------ economics
    function test_ECON_ExactPricesAndSplit() public {
        uint8[3] memory actions = [uint8(1), 2, 3];
        uint256[3] memory skus = [uint256(0), 7, 21];
        uint256[3] memory prices = [UNIT, 5 * UNIT, 10 * UNIT];
        for (uint256 i; i < 3; i++) {
            _eq(arcade.priceOf(actions[i]), prices[i], "price");
            uint256 p0 = imd.balanceOf(alice);
            uint256 s0 = imd.balanceOf(SINK);
            uint256 d0 = imd.balanceOf(DEV);
            uint256 a0 = imd.balanceOf(address(arcade));
            uint256 pot0 = arcade.weekOf(arcade.currentEpoch()).pot;
            uint256 l0 = arcade.liabilities();
            uint256 sup0 = imd.totalSupply();
            _buy(alice, actions[i], skus[i]);
            _eq(p0 - imd.balanceOf(alice), prices[i], "payer");
            _eq(imd.balanceOf(SINK) - s0, prices[i] / 4, "sink 25%");
            _eq(imd.balanceOf(DEV) - d0, prices[i] / 4, "dev 25%");
            _eq(imd.balanceOf(address(arcade)) - a0, prices[i] / 2, "retained 50%");
            _eq(arcade.weekOf(arcade.currentEpoch()).pot - pot0, prices[i] / 2, "pot 50%");
            _eq(arcade.liabilities() - l0, prices[i] / 2, "liabilities 50%");
            _eq(imd.totalSupply(), sup0, "supply");
            _eq(imd.allowance(alice, address(arcade)), 0, "exact approval consumed");
        }
        vm.expectRevert(RunArcade.BadAction.selector);
        arcade.priceOf(0);
        vm.expectRevert(RunArcade.BadAction.selector);
        arcade.priceOf(4);
        require(arcade.SINK() == SINK && arcade.DEV() == DEV, "recipients");
    }

    function test_ECON_AtomicRevertOnBadTokenBehaviour() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a);
        uint256 p0 = imd.balanceOf(alice);
        imd.setBlocked(DEV, true);
        vm.startPrank(alice);
        imd.approve(address(arcade), UNIT);
        vm.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.purchase(a, sig);
        vm.stopPrank();
        imd.setBlocked(DEV, false);
        imd.setShortCredit(SINK, true);
        vm.prank(alice);
        vm.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.purchase(a, sig);
        imd.setShortCredit(SINK, false);
        imd.setReturnFalse(true);
        vm.prank(alice);
        vm.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.purchase(a, sig);
        imd.setReturnFalse(false);
        _eq(imd.balanceOf(alice), p0, "payer restored");
        _eq(arcade.liabilities(), 0, "no liability");
        require(!arcade.nonceUsed(alice, a.nonce), "nonce restored");
        _eq(arcade.lastEntryId(), 0, "no entry");
        vm.prank(alice);
        _eq(arcade.purchase(a, sig), 1, "same admission later succeeds");
    }

    // ------------------------------------------------------------------ authority and owner-once roles
    function test_AUTH_OwnerPowersAreOnlyRolesOnceAndPause() public {
        vm.prank(alice);
        vm.expectRevert(RunArcade.NotOwner.selector);
        arcade.setPurchasesPaused(true);
        vm.prank(alice);
        vm.expectRevert(RunArcade.NotOwner.selector);
        arcade.configureRoles(vm.addr(1), vm.addr(2), vm.addr(3));
        vm.expectRevert(RunArcade.RolesAlreadyConfigured.selector);
        arcade.configureRoles(vm.addr(1), vm.addr(2), vm.addr(3));
        require(arcade.owner() == address(this), "owner immutable");
        // Owner can never call the self-only payout primitive.
        vm.expectRevert(RunArcade.OnlySelf.selector);
        arcade._deliverExact(address(this), 1);
    }

    function test_AUTH_RoleValidation() public {
        RunArcade x = new RunArcade(verifier, address(this), IArcadeToken(address(imd)));
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        vm.prank(alice);
        vm.expectRevert(RunArcade.RolesNotConfigured.selector);
        x.purchase(a, "");
        address c = address(new CodeSigner());
        address[6] memory bad = [address(0), SINK, DEV, c, adm, scorer];
        for (uint256 i; i < 4; i++) {
            vm.expectRevert(RunArcade.InvalidRoles.selector);
            x.configureRoles(bad[i], scorer, replayer);
        }
        vm.expectRevert(RunArcade.InvalidRoles.selector);
        x.configureRoles(adm, adm, replayer);
        vm.expectRevert(RunArcade.InvalidRoles.selector);
        x.configureRoles(adm, scorer, scorer);
        vm.expectRevert(RunArcade.InvalidRoles.selector);
        x.configureRoles(replayer, scorer, replayer);
        RunArcade y = new RunArcade(RunVerifier(address(new LookalikeVerifier())), address(this), IArcadeToken(address(imd)));
        vm.expectRevert(RunArcade.VerifierIdentity.selector);
        y.configureRoles(adm, scorer, replayer);
        vm.expectRevert(RunArcade.InvalidOwner.selector);
        new RunArcade(verifier, address(0), IArcadeToken(address(imd)));
        x.configureRoles(adm, scorer, replayer);
        require(x.rolesConfigured(), "configured");
    }

    function test_AUTH_AdmissionBindings() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a);
        vm.prank(alice);
        imd.approve(address(arcade), UNIT);
        vm.prank(bob);
        vm.expectRevert(RunArcade.NotWallet.selector);
        arcade.purchase(a, sig);
        // signature from another ledger's domain does not verify here
        RunArcade other = new RunArcade(verifier, address(this), IArcadeToken(address(imd)));
        vm.prank(address(other));
        bytes32 otherDigest = verifier.admissionDigest(a);
        bytes memory foreign = _sig(ADM_KEY, otherDigest);
        vm.prank(alice);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, foreign);
        // wrong key
        vm.prank(address(arcade));
        bytes32 d = verifier.admissionDigest(a);
        bytes memory wrong = _sig(OTHER_KEY, d);
        vm.prank(alice);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, wrong);
        // high-s malleated twin is rejected
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ADM_KEY, d);
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory high = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(alice);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, high);
        vm.prank(alice);
        arcade.purchase(a, sig);
        vm.prank(alice);
        vm.expectRevert(RunArcade.NonceUsed.selector);
        arcade.purchase(a, sig);
        // expired
        RunVerifier.Admission memory b = _adm(alice, 1, 0);
        b.expiry = block.timestamp - 1;
        bytes memory bs = _signAdm(b);
        vm.prank(alice);
        vm.expectRevert(RunVerifier.Expired.selector);
        arcade.purchase(b, bs);
        // reused seed commitment
        RunVerifier.Admission memory c = _adm(alice, 1, 0);
        c.seedCommitment = a.seedCommitment;
        bytes memory cs = _signAdm(c);
        vm.startPrank(alice);
        imd.approve(address(arcade), UNIT);
        vm.expectRevert(RunArcade.SeedCommitmentUsed.selector);
        arcade.purchase(c, cs);
        vm.stopPrank();
        // wrong rules hash
        RunVerifier.Admission memory r2 = _adm(alice, 1, 0);
        r2.rulesHash = keccak256("peperun-physics/1");
        bytes memory rs = _signAdm(r2);
        vm.prank(alice);
        vm.expectRevert(RunArcade.RulesHashMismatch.selector);
        arcade.purchase(r2, rs);
    }

    // ------------------------------------------------------------------ purchase-only pause
    function test_PAUSE_PurchaseOnlyNeverBlocksPayouts() public {
        uint256 e0 = arcade.currentEpoch();
        uint256 id = _buy(alice, 1, 0);
        _buy(bob, 2, 3);
        arcade.setPurchasesPaused(true);
        RunVerifier.Admission memory a = _adm(carol, 1, 0);
        bytes memory sig = _signAdm(a);
        vm.prank(carol);
        vm.expectRevert(RunArcade.PurchasesPaused.selector);
        arcade.purchase(a, sig);
        RunVerifier.Admission memory s2 = _adm(carol, 2, 4);
        bytes memory sig2 = _signAdm(s2);
        vm.prank(carol);
        vm.expectRevert(RunArcade.PurchasesPaused.selector);
        arcade.purchase(s2, sig2);
        // score, donation absorption, settlement and deferred claim all still work
        _submit(id, 1234);
        imd.mint(address(arcade), 3 * UNIT);
        _eq(arcade.absorbDonations(), 3 * UNIT, "absorb while paused");
        imd.setBlocked(alice, true);
        _toEnd(e0);
        vm.prank(carol);
        arcade.settle();
        _eq(arcade.unpaid(alice), 3 * UNIT + UNIT / 2 + 5 * UNIT / 2, "deferred");
        imd.setBlocked(alice, false);
        uint256 b0 = imd.balanceOf(alice);
        vm.prank(carol);
        arcade.claim(alice);
        _eq(imd.balanceOf(alice) - b0, 6 * UNIT, "claim while paused");
        _conserved(0);
        arcade.setPurchasesPaused(false);
        _buy(carol, 1, 0);
    }

    // ------------------------------------------------------------------ reentrancy
    function test_REENT_TokenCallbacksCannotReenter() public {
        uint256 id = _buy(alice, 1, 0);
        bytes[5] memory calls = [
            abi.encodeCall(RunArcade.settle, ()),
            abi.encodeCall(RunArcade.claim, (alice)),
            abi.encodeCall(RunArcade.absorbDonations, ()),
            abi.encodeCall(RunArcade.submitScore, (_score(id, 1), bytes(""), bytes(""))),
            abi.encodeCall(RunArcade.purchase, (_adm(alice, 1, 0), bytes("")))
        ];
        for (uint256 i; i < calls.length; i++) {
            imd.arm(address(arcade), calls[i]);
            _buy(bob, 2, i + 1);
            require(imd.hookRan() && !imd.hookOk(), "reentry succeeded");
            require(bytes4(imd.hookRet()) == RunArcade.Reentrancy.selector, "not Reentrancy");
        }
        // inside the settlement payout frame the self-only primitive is unreachable for the token
        _submit(id, 10);
        imd.arm(address(arcade), abi.encodeCall(RunArcade._deliverExact, (address(imd), 1)));
        _toEnd(arcade.currentEpoch());
        arcade.settle();
        require(imd.hookRan() && !imd.hookOk(), "deliver reentry");
        require(bytes4(imd.hookRet()) == RunArcade.OnlySelf.selector, "not OnlySelf");
        _conserved(0);
    }

    // ------------------------------------------------------------------ conservation
    function test_CONS_ExactPayoutAndDebt() public {
        uint256 e0 = arcade.currentEpoch();
        uint256 a = _buy(alice, 1, 0);
        uint256 b = _buy(bob, 1, 0);
        _buy(carol, 3, 21);
        _submit(a, 500);
        _submit(b, 400);
        imd.mint(address(arcade), 7);
        _conserved(7);
        _eq(arcade.absorbDonations(), 7, "donation");
        _eq(arcade.absorbDonations(), 0, "credited once");
        _conserved(0);
        uint256 pot = arcade.weekOf(e0).pot;
        _eq(pot, UNIT / 2 + UNIT / 2 + 5 * UNIT + 7, "pot");
        imd.setShortCredit(alice, true);
        _toEnd(e0);
        arcade.settle();
        _eq(arcade.unpaid(alice), pot, "short credit deferred in full");
        require(arcade.weekOf(e0).settled, "settled");
        _conserved(0);
        vm.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.claim(alice);
        _eq(arcade.unpaid(alice), pot, "failed claim keeps debt");
        imd.setShortCredit(alice, false);
        uint256 b0 = imd.balanceOf(alice);
        arcade.claim(alice);
        _eq(imd.balanceOf(alice) - b0, pot, "exact claim");
        vm.expectRevert(RunArcade.NothingUnpaid.selector);
        arcade.claim(alice);
        _conserved(0);
        _eq(imd.balanceOf(address(arcade)), 0, "arcade drained to zero exactly");
    }

    /// Random sequence of every state-changing user action; conservation must hold after each step.
    function testFuzz_CONS_RandomSequence(uint256 seed) public {
        address[3] memory ps = [alice, bob, carol];
        uint256 donations;
        uint256 skinSku = 1;
        for (uint256 step; step < 24; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 op = r % 9;
            address p = ps[(r >> 8) % 3];
            bool open = block.timestamp < arcade.entryCutoff(arcade.currentEpoch());
            if (op == 0 && open) {
                _buy(p, 1, 0);
            } else if (op == 1 && skinSku <= 20) {
                _buy(p, 2, skinSku++);
            } else if (op == 2 && open && !arcade.royalActive(p)) {
                _buy(p, 3, 21);
            } else if (op == 3 && arcade.lastEntryId() > 0) {
                uint256 id = 1 + (r >> 16) % arcade.lastEntryId();
                RunArcade.Entry memory e = arcade.entryOf(id);
                if (!e.scored && block.timestamp < arcade.epochEnd(e.epoch)) _submit(id, (r >> 32) % 2000);
            } else if (op == 4) {
                vm.warp(block.timestamp + (r >> 40) % 3 days);
            } else if (op == 5 && block.timestamp >= arcade.epochEnd(arcade.nextUnsettledEpoch())) {
                arcade.settle();
            } else if (op == 6) {
                imd.mint(address(arcade), (r >> 48) % UNIT);
                donations = imd.balanceOf(address(arcade)) - arcade.liabilities();
                if ((r >> 60) & 1 == 1) {
                    arcade.absorbDonations();
                    donations = 0;
                }
            } else if (op == 7) {
                imd.setBlocked(p, !imd.blocked(p));
            } else if (op == 8 && arcade.unpaid(p) > 0 && !imd.blocked(p)) {
                arcade.claim(p);
            }
            _conserved(donations);
        }
    }

    // ------------------------------------------------------------------ ties, rollover, timing
    function test_TIES_HigherWinsEqualGoesToEarliestEntry() public {
        uint256 e0 = arcade.currentEpoch();
        uint256 a = _buy(alice, 1, 0);
        uint256 b = _buy(bob, 1, 0);
        uint256 c = _buy(carol, 1, 0);
        _submit(c, 900);
        _submit(b, 900); // equal, earlier entry takes the lead
        _eq(arcade.weekOf(e0).bestEntryId, b, "earlier entry wins tie");
        _submit(a, 899);
        _eq(arcade.weekOf(e0).bestEntryId, b, "lower does not replace");
        RunVerifier.Score memory again = _score(c, 901);
        bytes memory g1 = _signScore(again, SCORE_KEY);
        bytes memory g2 = _signScore(again, REPLAY_KEY);
        vm.expectRevert(RunArcade.AlreadyScored.selector);
        arcade.submitScore(again, g1, g2);
        uint256 d = _buy(alice, 1, 0);
        _submit(d, 901);
        _eq(arcade.weekOf(e0).bestEntryId, d, "strictly higher wins");
        _toEnd(e0);
        uint256 b0 = imd.balanceOf(alice);
        uint256 pot = arcade.weekOf(e0).pot;
        arcade.settle();
        _eq(imd.balanceOf(alice) - b0, pot, "entire jackpot to winner");
        _eq(arcade.weekOf(e0).pot, 0, "pot cleared");
    }

    function test_TIES_ScoreCeiling() public {
        uint256 maxM = arcade.MAX_SCORE_METERS();
        _eq(maxM, 259_200, "cap");
        uint256 f = _buy(bob, 1, 0);
        RunVerifier.Score memory s = _score(f, maxM + 1);
        bytes memory s1 = _signScore(s, SCORE_KEY);
        bytes memory s2 = _signScore(s, REPLAY_KEY);
        vm.expectRevert(RunArcade.ScoreTooHigh.selector);
        arcade.submitScore(s, s1, s2);
    }

    function test_ROLLOVER_NoWinnerChainsForward() public {
        uint256 e0 = arcade.currentEpoch();
        _buy(alice, 1, 0); // never scored
        vm.expectRevert(RunArcade.WeekOpen.selector);
        arcade.settle();
        _toEnd(e0 + 1); // two closed weeks
        _eq(arcade.settle(), e0, "oldest first");
        _eq(arcade.weekOf(e0 + 1).pot, UNIT / 2, "rolled");
        _eq(arcade.settle(), e0 + 1, "then next");
        _eq(arcade.weekOf(e0 + 2).pot, UNIT / 2, "rolled again");
        uint256 id = _buy(bob, 1, 0);
        _submit(id, 1);
        _toEnd(e0 + 2);
        uint256 b0 = imd.balanceOf(bob);
        _eq(arcade.settle(), e0 + 2, "settled");
        _eq(imd.balanceOf(bob) - b0, UNIT, "carried pot plus new share");
        _conserved(0);
    }

    function testFuzz_TIME_Sunday2000UtcBoundaries(uint256 weeksAhead) public {
        weeksAhead = weeksAhead % 520;
        uint256 e = arcade.currentEpoch() + weeksAhead;
        uint256 end = arcade.epochEnd(e);
        _eq(end % 86_400, 72_000, "20:00 UTC");
        _eq((end / 86_400 + 4) % 7, 0, "Sunday");
        _eq(arcade.entryCutoff(e), end - 1_800, "19:30 entry cutoff");
        _eq(arcade.epochOf(end - 1), e, "last second in week");
        _eq(arcade.epochOf(end), e + 1, "close starts next week");
    }

    function test_TIME_CutoffScoreAndSettleEdges() public {
        uint256 e0 = arcade.currentEpoch();
        vm.warp(arcade.entryCutoff(e0) - 1);
        uint256 id = _buy(alice, 1, 0);
        vm.warp(arcade.entryCutoff(e0));
        RunVerifier.Admission memory a = _adm(bob, 1, 0);
        bytes memory sig = _signAdm(a);
        vm.prank(bob);
        vm.expectRevert(RunArcade.EntriesClosed.selector);
        arcade.purchase(a, sig);
        RunVerifier.Admission memory r = _adm(bob, 3, 21);
        bytes memory rsig = _signAdm(r);
        vm.prank(bob);
        vm.expectRevert(RunArcade.EntriesClosed.selector);
        arcade.purchase(r, rsig);
        _buy(bob, 2, 9); // permanent skins stay purchasable
        vm.warp(arcade.epochEnd(e0) - 1);
        RunVerifier.Score memory s = _score(id, 77);
        bytes memory s1 = _signScore(s, SCORE_KEY);
        bytes memory s2 = _signScore(s, REPLAY_KEY);
        vm.expectRevert(RunArcade.WeekOpen.selector);
        arcade.settle();
        vm.warp(arcade.epochEnd(e0));
        vm.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, s1, s2);
        arcade.settle();
    }

    // ------------------------------------------------------------------ skins and Royal
    function test_ROYAL_WeeklyNonStackingAndSkinsPersist() public {
        uint256 e0 = arcade.currentEpoch();
        for (uint256 sku = 1; sku <= 20; sku++) {
            _buy(alice, 2, sku);
            require(arcade.ownsSkin(alice, sku), "owned");
        }
        _eq(arcade.skinMask(alice), ((uint256(1) << 21) - 1) & ~uint256(1), "20 skins");
        RunVerifier.Admission memory dup = _adm(alice, 2, 5);
        bytes memory dsig = _signAdm(dup);
        vm.startPrank(alice);
        imd.approve(address(arcade), 5 * UNIT);
        vm.expectRevert(RunArcade.AlreadyOwned.selector);
        arcade.purchase(dup, dsig);
        vm.stopPrank();
        uint256[2] memory badSkus = [uint256(0), 21];
        for (uint256 i; i < 2; i++) {
            RunVerifier.Admission memory b = _adm(bob, 2, badSkus[i]);
            bytes memory bsig = _signAdm(b);
            vm.startPrank(bob);
            imd.approve(address(arcade), 5 * UNIT);
            vm.expectRevert(RunArcade.BadAction.selector);
            arcade.purchase(b, bsig);
            vm.stopPrank();
        }
        RunVerifier.Admission memory unowned = _adm(bob, 1, 4);
        bytes memory usig = _signAdm(unowned);
        vm.startPrank(bob);
        imd.approve(address(arcade), UNIT);
        vm.expectRevert(RunArcade.SkinNotOwned.selector);
        arcade.purchase(unowned, usig);
        vm.stopPrank();
        _buy(alice, 3, 21);
        require(arcade.royalActive(alice), "royal");
        RunVerifier.Admission memory again = _adm(alice, 3, 21);
        bytes memory asig = _signAdm(again);
        vm.startPrank(alice);
        imd.approve(address(arcade), 10 * UNIT);
        vm.expectRevert(RunArcade.RoyalActive.selector);
        arcade.purchase(again, asig);
        vm.stopPrank();
        uint256 id = _buy(alice, 1, 20);
        require(arcade.entryOf(id).royal, "entry snapshot royal");
        RunVerifier.Score memory s = _score(id, 5);
        s.royal = false; // cannot drop or add the flag at scoring time
        bytes memory s1 = _signScore(s, SCORE_KEY);
        bytes memory s2 = _signScore(s, REPLAY_KEY);
        vm.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(s, s1, s2);
        _toEnd(e0);
        require(!arcade.royalActive(alice), "royal expires at the weekly close");
        require(arcade.ownsSkin(alice, 20) && arcade.ownsSkin(alice, 0), "skins persist by wallet");
        uint256 id2 = _buy(alice, 1, 20);
        require(!arcade.entryOf(id2).royal, "new week entry not royal");
        _buy(alice, 3, 21); // may be bought again next week
    }

    // ------------------------------------------------------------------ re-derived findings (PoCs)
    /// F-01: the two configured score keys alone decide the winner. No replay, seed opening or input
    ///       is checked on-chain, so colluding keys crown a fabricated maximum for an unplayed entry.
    function test_POC_F01_ColludingScoreKeysCrownFabricatedWinner() public {
        uint256 e0 = arcade.currentEpoch();
        uint256 honest = _buy(alice, 1, 0);
        _submit(honest, 4_000);
        uint256 fabricated = _buy(carol, 1, 0); // no game was ever played
        RunVerifier.Score memory s = _score(fabricated, arcade.MAX_SCORE_METERS());
        s.replayHash = bytes32(0); // no replay exists
        arcade.submitScore(s, _signScore(s, SCORE_KEY), _signScore(s, REPLAY_KEY));
        _eq(arcade.weekOf(e0).bestEntryId, fabricated, "fabricated score leads");
        _toEnd(e0);
        uint256 c0 = imd.balanceOf(carol);
        arcade.settle();
        _eq(imd.balanceOf(carol) - c0, UNIT, "fabricated winner paid whole pot");
    }

    /// F-02: a signer that withholds the best score leaves no signer-independent ranking path.
    function test_POC_F02_WithheldBestScoreHasNoIndependentPath() public {
        uint256 e0 = arcade.currentEpoch();
        uint256 best = _buy(alice, 1, 0);
        uint256 lower = _buy(bob, 1, 0);
        _submit(lower, 100);
        RunVerifier.Score memory s = _score(best, 9_000);
        bytes memory replayOnly = _signScore(s, REPLAY_KEY);
        bytes memory selfSigned = _signScore(s, OTHER_KEY);
        // replay verifier signs, score authority withholds: every substitute is refused
        vm.prank(alice);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, selfSigned, replayOnly);
        vm.prank(alice);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, replayOnly, replayOnly);
        vm.prank(alice);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, "", "");
        _toEnd(e0);
        uint256 b0 = imd.balanceOf(bob);
        arcade.settle();
        _eq(imd.balanceOf(bob) - b0, UNIT, "lower score wins when best is withheld");
    }

    function test_POC_F02_WithholdAllForcesRollover() public {
        uint256 e0 = arcade.currentEpoch();
        _buy(alice, 1, 0);
        _buy(bob, 1, 0);
        _toEnd(e0);
        arcade.settle();
        _eq(arcade.weekOf(e0 + 1).pot, UNIT, "all withheld: rollover");
    }

    /// F-03: the seed secret is never opened on-chain; the commitment is opaque, and a known secret
    ///       re-salted with a new nonce yields a fresh commitment that the uniqueness check accepts.
    function test_POC_F03_SeedOpeningNeverChecked() public {
        bytes32 secret = keccak256("known-secret");
        RunVerifier.Admission memory a1 = _adm(alice, 1, 0);
        vm.prank(address(arcade));
        a1.seedCommitment = verifier.seedCommitment(alice, a1.nonce, secret);
        RunVerifier.Admission memory a2 = _adm(alice, 1, 0);
        vm.prank(address(arcade));
        a2.seedCommitment = verifier.seedCommitment(alice, a2.nonce, secret);
        require(a1.seedCommitment != a2.seedCommitment, "resalted differs");
        bytes memory g1 = _signAdm(a1);
        bytes memory g2 = _signAdm(a2);
        vm.startPrank(alice);
        imd.approve(address(arcade), UNIT);
        uint256 id1 = arcade.purchase(a1, g1);
        imd.approve(address(arcade), UNIT);
        uint256 id2 = arcade.purchase(a2, g2);
        vm.stopPrank();
        // Same secret drives both courses; nothing on-chain ever receives the secret or seed block.
        vm.prank(address(arcade));
        bytes32 seed1 = verifier.deriveSeed(id1, secret, blockhash(block.number - 1));
        require(seed1 != bytes32(0), "derivable off-chain");
        _submit(id1, 321);
        _submit(id2, 322);
        require(arcade.entryOf(id1).scored && arcade.entryOf(id2).scored, "accepted without opening");
    }

    /// CR-03: entry closes 1,800 s before the 20:00 UTC close but a full physics/2 run lasts
    ///        432,000 ticks / 60 = 7,200 s, so a late paid entry cannot have a full run scored.
    function test_POC_CR03_LateEntryFullRunCannotBeScored() public {
        uint256 e0 = arcade.currentEpoch();
        vm.warp(arcade.entryCutoff(e0) - 1);
        uint256 id = _buy(alice, 1, 0);
        uint256 fullRun = arcade.RUNTIME_TICK_CAP() / arcade.ENGINE_TICKS_PER_SECOND();
        _eq(fullRun, 7_200, "full run seconds");
        require(arcade.epochEnd(e0) - block.timestamp < fullRun, "window shorter than run");
        vm.warp(block.timestamp + fullRun);
        RunVerifier.Score memory s = _score(id, arcade.MAX_SCORE_METERS());
        bytes memory s1 = _signScore(s, SCORE_KEY);
        bytes memory s2 = _signScore(s, REPLAY_KEY);
        vm.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, s1, s2);
    }

    // ------------------------------------------------------------------ verifier primitive checks
    function test_VER_ScoreNeedsBothDistinctRolesAndFreshExpiry() public {
        uint256 id = _buy(alice, 1, 0);
        RunVerifier.Score memory s = _score(id, 10);
        bytes memory s1 = _signScore(s, SCORE_KEY);
        bytes memory s2 = _signScore(s, REPLAY_KEY);
        vm.prank(address(arcade));
        vm.expectRevert(RunVerifier.InvalidRoles.selector);
        verifier.verifyScore(s, scorer, scorer, s1, s1);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, s2, s1); // swapped order
        bytes memory shortSig = new bytes(64);
        vm.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, shortSig, s2);
        RunVerifier.Score memory t = _score(id, 10);
        t.expiry = block.timestamp - 1;
        bytes memory t1 = _signScore(t, SCORE_KEY);
        bytes memory t2 = _signScore(t, REPLAY_KEY);
        vm.expectRevert(RunVerifier.Expired.selector);
        arcade.submitScore(t, t1, t2);
        RunVerifier.Score memory u = _score(id, 10);
        u.wallet = bob;
        bytes memory u1 = _signScore(u, SCORE_KEY);
        bytes memory u2 = _signScore(u, REPLAY_KEY);
        vm.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(u, u1, u2);
        RunVerifier.Score memory w = _score(999, 10);
        vm.expectRevert(RunArcade.UnknownEntry.selector);
        arcade.submitScore(w, s1, s2);
        arcade.submitScore(s, s1, s2);
    }
}
