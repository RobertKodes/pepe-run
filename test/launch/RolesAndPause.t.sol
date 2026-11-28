// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {RunArcadeTestCase, MockIMD} from "../arcade/RunArcade.t.sol";

interface VmExtra {
    function assume(bool) external;
    function expectEmit(bool, bool, bool, bool) external;
    function expectRevert(bytes4) external;
}

contract SixDecimals {
    function decimals() external pure returns (uint8) {
        return 6;
    }
}

/// @notice arcade-launch-fit: code-free constructor, one-time owner role configuration, purchase-only pause.
contract RolesAndPauseTest is RunArcadeTestCase {
    VmExtra internal constant VX = VmExtra(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 internal constant EPOCH = 2900;
    MockIMD internal token;
    address internal adm;
    address internal sc;
    address internal rp;

    event RolesConfigured(
        address indexed admissionAuthority, address indexed scoreAuthority, address indexed replayVerifier
    );
    event PurchasesPausedSet(bool paused);

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + EPOCH * 604_800 + 100);
        VM.etch(IMD, type(MockIMD).runtimeCode);
        token = MockIMD(IMD);
        verifier = new RunVerifier();
        adm = VM.addr(authKey);
        sc = VM.addr(scoreKey);
        rp = VM.addr(replayKey);
        alice = VM.addr(aliceKey);
        arcade = new RunArcade(verifier, address(this), IArcadeToken(IMD));
        token.mint(alice, 1000 * E);
    }

    function _try(uint8 action, uint256 sku) internal returns (RunVerifier.Admission memory a, bytes memory sig) {
        a = _adm(alice, action, sku);
        sig = _signAdm(a, authKey);
        uint256 price = arcade.priceOf(action);
        VM.prank(alice);
        token.approve(address(arcade), price);
    }

    function _buy(uint8 action, uint256 sku) internal returns (uint256 id) {
        (RunVerifier.Admission memory a, bytes memory sig) = _try(action, sku);
        VM.prank(alice);
        id = arcade.purchase(a, sig);
    }

    // ------------------------------------------------------------ constructor
    function testConstructorStoresAndCallsNothing() public {
        // No address needs code: verifier and token may be undeployed (off mainnet).
        VM.chainId(11_155_111);
        address v = address(0x1111);
        address t = address(0x2222);
        RunArcade x = new RunArcade(RunVerifier(v), address(0xABCD), IArcadeToken(t));
        require(address(x.VERIFIER()) == v && address(x.IMD()) == t && x.owner() == address(0xABCD), "stored");
        require(!x.rolesConfigured() && !x.purchasesPaused(), "initial state");
        require(
            x.ADMISSION_AUTHORITY() == address(0) && x.SCORE_AUTHORITY() == address(0)
                && x.REPLAY_VERIFIER() == address(0)
        );
        require(x.UNIT() == 1e18 && x.RULES_HASH() == verifier.RULES_HASH(), "constants");
        require(x.GENESIS_EPOCH() == EPOCH && x.nextUnsettledEpoch() == EPOCH, "genesis");
    }

    function testConstructorRejectsZeroOwner() public {
        VX.expectRevert(RunArcade.InvalidOwner.selector);
        new RunArcade(verifier, address(0), IArcadeToken(IMD));
    }

    function testFuzzMainnetPinsToken(address t) public {
        VX.assume(t != IMD);
        VX.expectRevert(RunArcade.InvalidToken.selector);
        new RunArcade(verifier, address(this), IArcadeToken(t));
    }

    // ------------------------------------------------------------ unconfigured state
    function testPurchaseBeforeConfigurationReverts() public {
        (RunVerifier.Admission memory a, bytes memory sig) = _try(1, 0);
        VM.prank(alice);
        VX.expectRevert(RunArcade.RolesNotConfigured.selector);
        arcade.purchase(a, sig);
        arcade.setPurchasesPaused(true); // still the configuration error first
        VM.prank(alice);
        VX.expectRevert(RunArcade.RolesNotConfigured.selector);
        arcade.purchase(a, sig);
        require(token.balanceOf(alice) == 1000 * E, "nothing pulled");
    }

    function testWeeksBeforeConfigurationStrandNothing() public {
        token.mint(address(arcade), 4 * E); // a donation before configuration
        require(arcade.absorbDonations() == 4 * E, "absorbed");
        for (uint256 i; i < 3; i++) {
            _toEnd(EPOCH + i);
            require(arcade.settle() == EPOCH + i, "settles unconfigured");
        }
        require(arcade.weekOf(EPOCH + 3).pot == 4 * E && arcade.liabilities() == 4 * E, "rolled forward");
        arcade.configureRoles(adm, sc, rp);
        uint256 id = _buy(1, 0);
        _submit(id, 50);
        _toEnd(EPOCH + 3);
        require(arcade.settle() == EPOCH + 3, "settled");
        require(token.balanceOf(alice) == 1000 * E - E + 4 * E + E / 2, "whole pot paid");
        require(arcade.liabilities() == 0 && token.balanceOf(address(arcade)) == 0, "no stranded pot");
    }

    // ------------------------------------------------------------ configureRoles
    function testConfigureRolesOnceWithEvent() public {
        VX.expectEmit(true, true, true, true);
        emit RolesConfigured(adm, sc, rp);
        arcade.configureRoles(adm, sc, rp);
        require(arcade.rolesConfigured(), "configured");
        require(arcade.ADMISSION_AUTHORITY() == adm && arcade.SCORE_AUTHORITY() == sc && arcade.REPLAY_VERIFIER() == rp);
        VX.expectRevert(RunArcade.RolesAlreadyConfigured.selector);
        arcade.configureRoles(VM.addr(7), VM.addr(8), VM.addr(9));
        require(arcade.ADMISSION_AUTHORITY() == adm, "unchanged");
        _buy(1, 0);
    }

    function testFuzzConfigureRolesRefusesNonOwner(address caller) public {
        VX.assume(caller != address(this));
        VM.prank(caller);
        VX.expectRevert(RunArcade.NotOwner.selector);
        arcade.configureRoles(adm, sc, rp);
        require(!arcade.rolesConfigured(), "still unconfigured");
    }

    function testConfigureRolesRejectsBadSigners() public {
        address[3][8] memory bad = [
            [adm, adm, rp],
            [adm, sc, sc],
            [adm, sc, adm],
            [address(0), sc, rp],
            [adm, DEV, rp],
            [adm, sc, SINK],
            [address(verifier), sc, rp],
            [adm, sc, address(this)]
        ];
        for (uint256 i; i < bad.length; i++) {
            VX.expectRevert(RunArcade.InvalidRoles.selector);
            arcade.configureRoles(bad[i][0], bad[i][1], bad[i][2]);
        }
        require(!arcade.rolesConfigured(), "never configured");
    }

    function testFuzzConfigureRolesRejectsSharedSigner(uint256 k) public {
        k = 1 + (k % 1e30);
        address x = VM.addr(k);
        VX.assume(x != sc);
        VX.expectRevert(RunArcade.InvalidRoles.selector);
        arcade.configureRoles(x, sc, sc);
    }

    function testConfigureRolesChecksVerifierCodehash() public {
        // CR-01 at configuration: undeployed, permissive or extended verifier is refused.
        RunArcade x = new RunArcade(RunVerifier(address(0x1234)), address(this), IArcadeToken(IMD));
        VX.expectRevert(RunArcade.InvalidRoles.selector);
        x.configureRoles(adm, sc, rp);
        VM.etch(address(0x1234), hex"00");
        VX.expectRevert(RunArcade.VerifierIdentity.selector);
        x.configureRoles(adm, sc, rp);
        VM.etch(address(0x1234), address(verifier).code);
        x.configureRoles(adm, sc, rp); // deployed later with the exact runtime: accepted
    }

    function testConfigureRolesChecksTokenDecimals() public {
        VM.chainId(11_155_111);
        RunArcade six = new RunArcade(verifier, address(this), IArcadeToken(address(new SixDecimals())));
        VX.expectRevert(RunArcade.InvalidToken.selector);
        six.configureRoles(adm, sc, rp);
        RunArcade none = new RunArcade(verifier, address(this), IArcadeToken(address(0x2222)));
        VX.expectRevert(RunArcade.InvalidToken.selector);
        none.configureRoles(adm, sc, rp);
        RunArcade ok = new RunArcade(verifier, address(this), IArcadeToken(address(new MockIMD())));
        ok.configureRoles(adm, sc, rp);
    }

    // ------------------------------------------------------------ pause
    function testFuzzPauseRefusesNonOwner(address caller, bool p) public {
        VX.assume(caller != address(this));
        VM.prank(caller);
        VX.expectRevert(RunArcade.NotOwner.selector);
        arcade.setPurchasesPaused(p);
        require(!arcade.purchasesPaused(), "unchanged");
    }

    function testFuzzPauseBlocksEveryPurchaseKind(uint8 kind) public {
        arcade.configureRoles(adm, sc, rp);
        VX.expectEmit(false, false, false, true);
        emit PurchasesPausedSet(true);
        arcade.setPurchasesPaused(true);
        uint8 action = uint8(1 + kind % 3);
        uint256 sku = action == 1 ? 0 : action == 2 ? 1 + kind % 20 : 21;
        (RunVerifier.Admission memory a, bytes memory sig) = _try(action, sku);
        VM.prank(alice);
        VX.expectRevert(RunArcade.PurchasesPaused.selector);
        arcade.purchase(a, sig);
        require(token.balanceOf(alice) == 1000 * E && !arcade.nonceUsed(alice, a.nonce), "nothing taken");
        VX.expectEmit(false, false, false, true);
        emit PurchasesPausedSet(false);
        arcade.setPurchasesPaused(false);
        uint256 price = arcade.priceOf(action);
        VM.prank(alice);
        arcade.purchase(a, sig);
        require(token.balanceOf(alice) == 1000 * E - price, "resumed");
    }

    function testPauseNeverBlocksScoresSettlementOrPayout() public {
        arcade.configureRoles(adm, sc, rp);
        uint256 id = _buy(1, 0);
        arcade.setPurchasesPaused(true);
        _submit(id, 777);
        token.mint(address(arcade), E);
        require(arcade.absorbDonations() == E, "donations while paused");
        _toEnd(EPOCH);
        arcade.settle();
        require(token.balanceOf(alice) == 1000 * E - E + E / 2 + E, "payout while paused");
        _toEnd(EPOCH + 1);
        arcade.settle(); // empty week rolls over while paused
    }

    function testFuzzPaymentPulledFromSenderOnly(address relayer) public {
        arcade.configureRoles(adm, sc, rp);
        VX.assume(relayer != alice);
        (RunVerifier.Admission memory a, bytes memory sig) = _try(1, 0);
        VM.prank(relayer);
        VX.expectRevert(RunArcade.NotWallet.selector);
        arcade.purchase(a, sig);
        require(token.balanceOf(alice) == 1000 * E, "no third-party pull");
    }
}
