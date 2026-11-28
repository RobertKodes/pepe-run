// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {AuditBase} from "../audit-contracts/ContractAudit.t.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {RunVerifier} from "../../src/RunVerifier.sol";
import {deployArcade} from "./ArcadeDeploy.sol";

/// @dev ERC-20 fixture with opt-in transfer and supply faults.
contract AccountingToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    address public faultRecipient;
    uint8 public faultMode; // 0 exact, 1 false, 2 short credit, 3 unrelated mint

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
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        if (to == faultRecipient && faultMode == 2) {
            balanceOf[to] += amount / 2;
            balanceOf[address(1)] += amount - amount / 2;
        } else {
            balanceOf[to] += amount;
        }
        if (to == faultRecipient && faultMode == 3) {
            balanceOf[address(1)] += 1;
            totalSupply += 1;
        }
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

    function _expectFailedBuy(address wallet, uint8 action, uint256 sku, bytes4 error) internal {
        RunVerifier.Admission memory admission = _adm(wallet, action, sku, bytes32(0));
        bytes memory signature = _sigAdm(arcade, admission, ADM_KEY);
        _approve(wallet, arcade.priceOf(action));
        VM.expectRevert(error);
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

        _expectFailedBuy(alice, 1, 0, RunArcade.TokenTransferFailed.selector);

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

        _expectFailedBuy(alice, 1, 0, RunArcade.TokenTransferFailed.selector);

        require(token.balanceOf(alice) == payerBefore, "payer restored");
        require(token.balanceOf(SINK) == sinkBefore && token.balanceOf(DEV) == developerBefore, "recipients restored");
        require(token.balanceOf(address(arcade)) == 0 && arcade.liabilities() == 0, "funding restored");
        require(arcade.lastEntryId() == 0 && !arcade.nonceUsed(alice, 1), "admission restored");
    }

    function test_ShortInboundCreditRevertsDeveloperPurchase() public {
        token.configureFault(address(arcade), 2);

        _expectFailedBuy(DEV, 3, 21, RunArcade.TokenTransferFailed.selector);

        require(token.balanceOf(DEV) == 100 * E, "developer debit rolled back");
        require(token.allowance(DEV, address(arcade)) == 10 * E, "allowance rolled back");
        require(token.balanceOf(address(arcade)) == 0 && token.balanceOf(address(1)) == 0, "credits rolled back");
        require(!arcade.royalActive(DEV) && arcade.liabilities() == 0, "royal and liabilities rolled back");
    }

    function test_ExactSplitWithSupplyChangeRevertsDeveloperPurchase() public {
        token.configureFault(DEV, 3);

        _expectFailedBuy(DEV, 2, 20, RunArcade.TokenSupplyChanged.selector);

        require(token.totalSupply() == 200 * E && token.balanceOf(address(1)) == 0, "mint rolled back");
        require(token.balanceOf(DEV) == 100 * E && token.balanceOf(SINK) == 0, "split rolled back");
        require(!arcade.ownsSkin(DEV, 20) && arcade.liabilities() == 0, "skin and liabilities rolled back");
    }

    function testFuzz_AtomicSplitFaultAcrossPrices(uint8 actionSeed, bool developerPays, bool sinkFault, bool shortCredit)
        public
    {
        uint8 action = uint8(actionSeed % 3 + 1);
        uint256 sku = action == 1 ? 0 : action == 2 ? 20 : 21;
        address payer = developerPays ? DEV : alice;
        address recipient = sinkFault ? SINK : DEV;
        uint256 price = arcade.priceOf(action);
        uint256 payerBefore = token.balanceOf(payer);
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();
        uint256 nonce = nonceSeq + 1;

        token.configureFault(recipient, shortCredit ? 2 : 1);
        _expectFailedBuy(payer, action, sku, RunArcade.TokenTransferFailed.selector);

        require(token.balanceOf(payer) == payerBefore && token.balanceOf(DEV) == developerBefore, "wallet rollback");
        require(token.balanceOf(SINK) == 0 && token.balanceOf(address(arcade)) == 0, "split rollback");
        require(token.balanceOf(address(1)) == 0 && token.totalSupply() == supplyBefore, "token rollback");
        require(arcade.liabilities() == 0 && arcade.weekOf(arcade.currentEpoch()).pot == 0, "ledger rollback");
        require(!arcade.nonceUsed(payer, nonce) && arcade.lastEntryId() == 0, "admission rollback");

        token.configureFault(address(0), 0);
        _buy(payer, action, sku);
        require(token.balanceOf(address(arcade)) == price / 2 && arcade.liabilities() == price / 2, "retry funded");
        require(token.balanceOf(SINK) == price / 4, "retry burned");
        require(token.balanceOf(DEV) == developerBefore - (developerPays ? price : 0) + price / 4, "retry developer");
    }
}
