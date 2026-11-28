// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {AuditBase} from "../audit-contracts/ContractAudit.t.sol";
import {deployArcade} from "./ArcadeDeploy.sol";

interface WVm {
    function expectEmit(bool, bool, bool, bool) external;
    function expectRevert(bytes4) external;
    function assume(bool) external;
}

/// @dev ERC-20 fixture that can fail or deliver inexactly to one recipient.
contract RefusingToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    address public refused;
    uint8 public mode; // 0 revert, 1 move then return false, 2 move half, 3 full debit with half credit

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
        totalSupply += a;
    }

    function refuse(address r, uint8 m) external {
        refused = r;
        mode = m;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        if (to != address(0) && to == refused) {
            if (mode == 0) revert("refused");
            if (mode == 1) {
                _move(msg.sender, to, a);
                return false;
            }
            _move(msg.sender, to, a / 2);
            if (mode == 3) _move(msg.sender, address(1), a - a / 2);
            return true;
        }
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address t, uint256 a) private {
        balanceOf[f] -= a;
        balanceOf[t] += a;
    }
}

abstract contract WinnerBase is AuditBase {
    WVm internal constant WX = WVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 internal constant EPOCH = 2950;
    RefusingToken internal token;

    function _approve(address w, uint256 amount) internal override {
        VM.prank(w);
        token.approve(address(arcade), amount);
    }
}

contract WinnerDeliveryTest is WinnerBase {
    event PayoutDeferred(uint256 indexed epoch, address indexed winner, uint256 amount);
    event PayoutClaimed(address indexed winner, uint256 amount);

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + EPOCH * 604_800 + 3_600);
        VM.etch(IMD, type(RefusingToken).runtimeCode);
        token = RefusingToken(IMD);
        tok = IArcadeToken(IMD);
        _initActors();
        _deploy();
        token.mint(alice, 1000 * E);
        token.mint(mallory, 1000 * E);
        token.mint(bob, 1000 * E);
    }

    function _win(address w, uint256 games) internal returns (uint256 pot) {
        uint256 id = _buy(w, 1, 0);
        for (uint256 i = 1; i < games; ++i) {
            _buy(bob, 1, 0);
        }
        _submit(id, 7, keccak256("w"));
        pot = games * E / 2;
    }

    function test_NormalPayoutImmediate() public {
        uint256 pot = _win(alice, 3);
        uint256 a0 = token.balanceOf(alice);
        VM.warp(arcade.epochEnd(EPOCH));
        arcade.settle();
        require(token.balanceOf(alice) == a0 + pot && arcade.unpaid(alice) == 0 && arcade.liabilities() == 0, "paid");
    }

    function test_DeliveryHelperIsSelfOnly() public {
        WX.expectRevert(RunArcade.OnlySelf.selector);
        arcade._deliverExact(mallory, 0);
    }

    function _deferCase(uint8 mode) internal {
        uint256 pot = _win(mallory, 2);
        token.refuse(mallory, mode);
        VM.warp(arcade.epochEnd(EPOCH + 1));
        uint256 owed = pot;
        uint256 winnerBefore = token.balanceOf(mallory);
        WX.expectEmit(true, true, false, true);
        emit PayoutDeferred(EPOCH, mallory, owed);
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == EPOCH + 1 && arcade.weekOf(EPOCH).settled, "closed");
        require(arcade.unpaid(mallory) == owed && arcade.liabilities() == owed, "recorded");
        require(token.balanceOf(address(arcade)) == owed, "fully backed");
        require(token.balanceOf(mallory) == winnerBefore && token.balanceOf(address(1)) == 0, "transfer rolled back");
        // donations never absorb the deferred amount
        require(arcade.absorbDonations() == 0, "not a donation");
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == EPOCH + 2, "advances");
        // retry while still refused fails and keeps the record
        WX.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.claim(mallory);
        require(arcade.unpaid(mallory) == owed, "kept");
        require(token.balanceOf(address(arcade)) >= arcade.liabilities(), "claim rollback remains backed");
        token.refuse(address(0), 0);
        uint256 m0 = token.balanceOf(mallory);
        WX.expectEmit(true, false, false, true);
        emit PayoutClaimed(mallory, owed);
        VM.prank(alice);
        arcade.claim(mallory);
        require(token.balanceOf(mallory) == m0 + owed && token.balanceOf(alice) == 1000 * E, "only winner paid");
        require(arcade.unpaid(mallory) == 0 && arcade.liabilities() == 0, "cleared");
        WX.expectRevert(RunArcade.NothingUnpaid.selector);
        arcade.claim(mallory);
    }

    function test_DeferOnRevert() public {
        _deferCase(0);
    }

    function test_DeferOnFalse() public {
        _deferCase(1);
    }

    function test_DeferOnShortDelivery() public {
        _deferCase(2);
    }

    function test_DeferOnFullDebitWithShortWinnerCredit() public {
        _deferCase(3);
    }

    function test_ShortDeliveryRollsBackAndNextWeekPaysWhilePaused() public {
        uint256 oldId = _buy(mallory, 1, 0);
        _submit(oldId, 7, keccak256("short old week"));
        uint256 oldWinnerBefore = token.balanceOf(mallory);

        VM.warp(arcade.epochStart(EPOCH + 1) + 3_600);
        uint256 nextId = _buy(alice, 1, 0);
        _submit(nextId, 9, keccak256("next week"));
        uint256 nextWinnerBefore = token.balanceOf(alice);

        token.refuse(mallory, 3);
        VM.warp(arcade.epochEnd(EPOCH + 1));
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == EPOCH + 1, "old week advances");
        require(token.balanceOf(mallory) == oldWinnerBefore, "partial credit rolled back");
        require(arcade.unpaid(mallory) == E / 2, "full old pot remains owed");
        require(token.balanceOf(address(arcade)) == E && arcade.liabilities() == E, "both weeks funded");

        arcade.setPurchasesPaused(true);
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == EPOCH + 2, "next week settles");
        require(token.balanceOf(alice) == nextWinnerBefore + E / 2, "next winner paid immediately");
        require(arcade.unpaid(mallory) == E / 2 && arcade.liabilities() == E / 2, "old debt remains funded");

        token.refuse(address(0), 0);
        VM.prank(bob);
        arcade.claim(mallory);
        require(token.balanceOf(mallory) == oldWinnerBefore + E / 2, "permissionless claim while paused");
        require(arcade.unpaid(mallory) == 0 && arcade.liabilities() == 0, "all liabilities cleared");
    }

    function test_DeferredWinnerAlsoWinsNextWeekWithDonationAndPause() public {
        uint256 firstId = _buy(mallory, 1, 0);
        _submit(firstId, 7, keccak256("first week"));

        VM.warp(arcade.epochStart(EPOCH + 1) + 3_600);
        uint256 secondId = _buy(mallory, 1, 0);
        _submit(secondId, 8, keccak256("second week"));
        token.mint(address(arcade), 2 * E);
        require(arcade.absorbDonations() == 2 * E, "donation credited once");
        uint256 winnerBefore = token.balanceOf(mallory);

        token.refuse(mallory, 3);
        arcade.setPurchasesPaused(true);
        VM.warp(arcade.epochEnd(EPOCH + 1));
        arcade.settle();
        require(arcade.unpaid(mallory) == E / 2, "first pot deferred in full");
        require(arcade.liabilities() == 3 * E && token.balanceOf(address(arcade)) == 3 * E, "both weeks funded");
        require(arcade.absorbDonations() == 0, "unpaid never treated as a donation");

        token.refuse(address(0), 0);
        arcade.settle();
        require(token.balanceOf(mallory) == winnerBefore + 5 * E / 2, "second pot paid immediately");
        require(arcade.unpaid(mallory) == E / 2 && arcade.liabilities() == E / 2, "first debt remains");
        require(token.balanceOf(address(arcade)) == E / 2, "first debt backed");

        VM.prank(bob);
        arcade.claim(mallory);
        require(token.balanceOf(mallory) == winnerBefore + 3 * E, "both pots paid to the winner");
        require(arcade.unpaid(mallory) == 0 && arcade.liabilities() == 0, "all debts cleared while paused");
        require(token.balanceOf(address(arcade)) == 0, "no funded unit lost");
    }

    function test_DonationAbsorbedButNotUnpaid() public {
        _win(mallory, 1);
        token.refuse(mallory, 0);
        VM.warp(arcade.epochEnd(EPOCH));
        arcade.settle();
        token.mint(address(arcade), 3 * E);
        require(arcade.absorbDonations() == 3 * E, "only the donation");
        require(arcade.liabilities() == 3 * E + E / 2, "both owed");
    }

    function testFuzz_DeferredAmountExact(uint8 games, uint8 mode, address caller) public {
        games = uint8(1 + games % 20);
        mode = mode % 4;
        WX.assume(caller != address(0));
        uint256 pot = _win(mallory, games);
        token.refuse(mallory, mode);
        VM.warp(arcade.epochEnd(EPOCH));
        VM.prank(caller);
        arcade.settle();
        uint256 owed = pot;
        require(arcade.unpaid(mallory) == owed && arcade.liabilities() == owed, "exact");
        token.refuse(address(0), 0);
        uint256 m0 = token.balanceOf(mallory);
        uint256 c0 = token.balanceOf(caller);
        VM.prank(caller);
        arcade.claim(mallory);
        if (caller != mallory) require(token.balanceOf(caller) == c0, "caller unpaid");
        require(token.balanceOf(mallory) == m0 + owed && token.balanceOf(address(arcade)) == 0, "exact claim");
    }

    function testFuzz_OwnerCannotTouchUnpaid(bool paused) public {
        _win(mallory, 2);
        token.refuse(mallory, 0);
        VM.warp(arcade.epochEnd(EPOCH));
        arcade.settle();
        arcade.setPurchasesPaused(paused);
        token.refuse(address(0), 0);
        arcade.claim(mallory);
        require(arcade.unpaid(mallory) == 0 && token.balanceOf(address(this)) == 0, "pause never blocks payout");
    }
}

contract WinnerHandler is WinnerBase {
    address[3] internal actors;

    constructor(RunVerifier v, RunArcade a, RefusingToken t) {
        verifier = v;
        arcade = a;
        token = t;
        tok = IArcadeToken(address(t));
        _initActors();
        actors = [alice, bob, mallory];
    }

    function buy(uint256 who) external {
        address w = actors[who % 3];
        if (token.balanceOf(w) < E) return;
        _buy(w, 1, 0);
    }

    function score(uint256 seed, uint256 meters) external {
        uint256 last = arcade.lastEntryId();
        if (last == 0) return;
        uint256 id = 1 + seed % last;
        RunArcade.Entry memory e = arcade.entryOf(id);
        if (e.scored || block.timestamp >= arcade.epochEnd(e.epoch)) return;
        _submit(id, meters % 1000, bytes32(seed));
    }

    function refuse(uint256 who, uint8 mode) external {
        token.refuse(who % 4 == 3 ? address(0) : actors[who % 4], mode % 4);
    }

    function donate(uint256 amount) external {
        token.mint(address(arcade), amount % (2 * E));
    }

    function absorb() external {
        arcade.absorbDonations();
    }

    function elapse(uint256 dt) external {
        VM.warp(block.timestamp + dt % 3 days);
    }

    function settleOne() external {
        if (block.timestamp < arcade.epochEnd(arcade.nextUnsettledEpoch())) return;
        arcade.settle(); // must never revert once the week is closed
    }

    function claimOne(uint256 who) external {
        address w = actors[who % 3];
        if (arcade.unpaid(w) == 0) return;
        try arcade.claim(w) {} catch {}
    }

    function unpaidSum() external view returns (uint256 s) {
        for (uint256 i; i < 3; ++i) {
            s += arcade.unpaid(actors[i]);
        }
    }
}

contract WinnerDeliveryInvariant is WinnerBase {
    WinnerHandler internal handler;

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + EPOCH * 604_800 + 3_600);
        VM.etch(IMD, type(RefusingToken).runtimeCode);
        token = RefusingToken(IMD);
        tok = IArcadeToken(IMD);
        _initActors();
        verifier = new RunVerifier();
        arcade = deployArcade(
            verifier, address(this), VM.addr(ADM_KEY), VM.addr(SCORE_KEY), VM.addr(REPLAY_KEY), IArcadeToken(IMD)
        );
        handler = new WinnerHandler(verifier, arcade, token);
        token.mint(alice, 200 * E);
        token.mint(bob, 200 * E);
        token.mint(mallory, 200 * E);
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(handler);
    }

    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 40
    function invariant_BalanceCoversPotsAndUnpaid() public view {
        uint256 open;
        uint256 next = arcade.nextUnsettledEpoch();
        for (uint256 e = next; e <= arcade.currentEpoch() + 1; ++e) {
            open += arcade.weekOf(e).pot;
        }
        uint256 owed = open + handler.unpaidSum();
        require(arcade.liabilities() == owed, "liabilities == open pots + unpaid");
        require(token.balanceOf(address(arcade)) >= owed, "balance covers pots + unpaid");
    }
}
