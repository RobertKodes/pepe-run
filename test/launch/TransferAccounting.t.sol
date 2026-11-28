// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {AuditBase} from "../audit-contracts/ContractAudit.t.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {RunVerifier} from "../../src/RunVerifier.sol";
import {deployArcade} from "./ArcadeDeploy.sol";

/// @dev ERC-20 fixture with opt-in false-return and short-credit behavior for outgoing transfers.
contract AccountingToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    address public faultRecipient;
    uint8 public faultMode; // 0 exact, 1 false without transfer, 2 credit half while debiting half

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function configureFault(address recipient, uint8 mode) external {
        faultRecipient = recipient;
        faultMode = mode;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (to == faultRecipient && faultMode == 1) return false;
        uint256 delivered = to == faultRecipient && faultMode == 2 ? amount / 2 : amount;
        _move(msg.sender, to, delivered);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract TransferAccountingTest is AuditBase {
    AccountingToken internal token;

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + 2_950 * 604_800 + 3_600);
        VM.etch(IMD, type(AccountingToken).runtimeCode);
        token = AccountingToken(IMD);
        tok = IArcadeToken(IMD);
        _initActors();
        verifier = new RunVerifier();
        arcade = deployArcade(verifier, address(this), VM.addr(ADM_KEY), VM.addr(SCORE_KEY), VM.addr(REPLAY_KEY), tok);
        token.mint(alice, 100 * E);
        token.mint(DEV, 100 * E);
    }

    function _approve(address wallet, uint256 amount) internal override {
        VM.prank(wallet);
        token.approve(address(arcade), amount);
    }

    function _expectFailedBuy(address wallet, uint8 action, uint256 sku) internal {
        RunVerifier.Admission memory admission = _adm(wallet, action, sku, bytes32(0));
        bytes memory signature = _sigAdm(arcade, admission, ADM_KEY);
        _approve(wallet, arcade.priceOf(action));
        VM.expectRevert(RunArcade.TokenTransferFailed.selector);
        VM.prank(wallet);
        arcade.purchase(admission, signature);
    }

    function test_DeveloperPayerGetsAllThreePricesWithExactSplit() public {
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();

        _buy(DEV, 1, 0);
        _buy(DEV, 2, 20);
        _buy(DEV, 3, 21);

        uint256 totalPrice = E + 5 * E + 10 * E;
        require(token.balanceOf(DEV) == developerBefore - totalPrice + totalPrice / 4, "developer net");
        require(token.balanceOf(SINK) == totalPrice / 4, "sink share");
        require(token.balanceOf(address(arcade)) == totalPrice / 2, "retained jackpot");
        require(arcade.weekOf(arcade.currentEpoch()).pot == totalPrice / 2, "week pot");
        require(arcade.liabilities() == totalPrice / 2, "liability");
        require(token.totalSupply() == supplyBefore, "supply preserved");
    }

    function testFuzz_DeveloperIsPayerForEachPrice(uint8 actionSeed, uint8 skuSeed) public {
        uint8 action = uint8(actionSeed % 3 + 1);
        uint256 sku;
        if (action == 1) sku = 0;
        else if (action == 2) sku = uint256(skuSeed) % 20 + 1;
        else sku = 21;

        uint256 price = arcade.priceOf(action);
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();
        _buy(DEV, action, sku);

        require(token.balanceOf(DEV) == developerBefore - price + price / 4, "wallet funded");
        require(token.balanceOf(SINK) == price / 4, "sink exact");
        require(token.balanceOf(address(arcade)) == price / 2, "jackpot exact");
        require(arcade.liabilities() == price / 2 && arcade.weekOf(arcade.currentEpoch()).pot == price / 2, "ledger");
        require(token.totalSupply() == supplyBefore, "supply unchanged");
    }

    function test_FalseDeveloperTransferRevertsPurchaseAtomically() public {
        uint256 payerBefore = token.balanceOf(alice);
        uint256 sinkBefore = token.balanceOf(SINK);
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();
        token.configureFault(DEV, 1);

        _expectFailedBuy(alice, 1, 0);

        require(token.balanceOf(alice) == payerBefore, "payer restored");
        require(token.balanceOf(SINK) == sinkBefore && token.balanceOf(DEV) == developerBefore, "recipients restored");
        require(token.balanceOf(address(arcade)) == 0 && arcade.liabilities() == 0, "ledger restored");
        require(token.totalSupply() == supplyBefore, "supply restored");
        require(arcade.lastEntryId() == 0 && !arcade.nonceUsed(alice, 1), "purchase state restored");

        token.configureFault(address(0), 0);
        require(_buy(alice, 1, 0) == 1, "purchase remains usable");
        require(token.balanceOf(address(arcade)) == E / 2 && arcade.liabilities() == E / 2, "successful retry");
    }

    function test_ShortSinkCreditRevertsPurchaseAtomically() public {
        uint256 payerBefore = token.balanceOf(alice);
        uint256 sinkBefore = token.balanceOf(SINK);
        uint256 developerBefore = token.balanceOf(DEV);
        token.configureFault(SINK, 2);

        _expectFailedBuy(alice, 1, 0);

        require(token.balanceOf(alice) == payerBefore, "payer restored");
        require(token.balanceOf(SINK) == sinkBefore && token.balanceOf(DEV) == developerBefore, "recipients restored");
        require(token.balanceOf(address(arcade)) == 0 && arcade.liabilities() == 0, "funding restored");
        require(arcade.lastEntryId() == 0 && !arcade.nonceUsed(alice, 1), "admission restored");
    }
}
