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
    uint8 public faultMode; // 0 exact, 1 false, 2 short credit, 3 unrelated mint, 4 revert, 5 transferFrom false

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
        if (to == faultRecipient && faultMode == 4) revert("refused");
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (to == faultRecipient && faultMode == 4) revert("refused");
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return to != faultRecipient || faultMode != 5;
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

    // ------------------------------------------------------------ recheck regressions (e5 accounting-recheck)

    function _assertUntouched(address payer, uint256 payerBefore, uint256 developerBefore, uint256 supplyBefore)
        internal
        view
    {
        require(token.balanceOf(payer) == payerBefore && token.balanceOf(DEV) == developerBefore, "wallets restored");
        require(token.balanceOf(SINK) == 0 && token.balanceOf(address(arcade)) == 0, "split restored");
        require(token.balanceOf(address(1)) == 0 && token.totalSupply() == supplyBefore, "token restored");
        require(arcade.liabilities() == 0 && arcade.weekOf(arcade.currentEpoch()).pot == 0, "ledger restored");
        require(arcade.lastEntryId() == 0, "no entry recorded");
    }

    function testFuzz_RevertingTransferRevertsEveryPriceAtomically(uint8 actionSeed, uint8 target, bool developerPays)
        public
    {
        uint8 action = uint8(actionSeed % 3 + 1);
        uint256 sku = action == 1 ? 0 : action == 2 ? 7 : 21;
        address payer = developerPays ? DEV : alice;
        address recipient = target % 3 == 0 ? SINK : target % 3 == 1 ? DEV : address(arcade);
        uint256 payerBefore = token.balanceOf(payer);
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();
        token.configureFault(recipient, 4);

        _expectFailedBuy(payer, action, sku, RunArcade.TokenTransferFailed.selector);
        _assertUntouched(payer, payerBefore, developerBefore, supplyBefore);
        require(!arcade.ownsSkin(payer, 7) && !arcade.royalActive(payer), "no entitlement");
    }

    function testFuzz_FalseInboundTransferFromRevertsEveryPrice(uint8 actionSeed, bool developerPays) public {
        uint8 action = uint8(actionSeed % 3 + 1);
        uint256 sku = action == 1 ? 0 : action == 2 ? 3 : 21;
        address payer = developerPays ? DEV : alice;
        uint256 payerBefore = token.balanceOf(payer);
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();
        token.configureFault(address(arcade), 5);

        _expectFailedBuy(payer, action, sku, RunArcade.TokenTransferFailed.selector);
        _assertUntouched(payer, payerBefore, developerBefore, supplyBefore);
    }

    function testFuzz_SupplyChangeOnAnySplitLegReverts(uint8 actionSeed, uint8 target) public {
        uint8 action = uint8(actionSeed % 3 + 1);
        uint256 sku = action == 1 ? 0 : action == 2 ? 11 : 21;
        address recipient = target % 3 == 0 ? SINK : target % 3 == 1 ? DEV : address(arcade);
        uint256 payerBefore = token.balanceOf(alice);
        uint256 developerBefore = token.balanceOf(DEV);
        uint256 supplyBefore = token.totalSupply();
        token.configureFault(recipient, 3);

        _expectFailedBuy(alice, action, sku, RunArcade.TokenSupplyChanged.selector);
        _assertUntouched(alice, payerBefore, developerBefore, supplyBefore);
    }

    /// @dev Developer pays every price, wins the week, and the full pot is paid to DEV as winner with
    ///      no extra fee: the 25% developer leg is taken at purchase only.
    function test_DeveloperPayerWinsFullPot() public {
        uint256 id = _buy(DEV, 1, 0);
        _buy(DEV, 2, 5);
        _buy(DEV, 3, 21);
        _submit(id, 42, keccak256("dev run"));
        uint256 pot = (E + 5 * E + 10 * E) / 2;
        uint256 epoch = arcade.currentEpoch();
        require(arcade.weekOf(epoch).pot == pot, "pot");
        uint256 developerBefore = token.balanceOf(DEV);
        VM.warp(arcade.epochEnd(epoch));
        VM.prank(bob);
        arcade.settle();
        require(token.balanceOf(DEV) == developerBefore + pot, "developer paid whole pot as winner");
        require(arcade.liabilities() == 0 && token.balanceOf(address(arcade)) == 0, "nothing left");
        require(arcade.unpaid(DEV) == 0 && arcade.weekOf(epoch).settled, "settled");
    }

    /// @dev Supply-changing payout is rolled back by the self-call, recorded as fully funded unpaid
    ///      debt, a claim under the same fault reverts with the debt kept, and a permissionless claim
    ///      during a purchase pause pays exactly once.
    function test_SupplyChangingPayoutDefersFullyFundedDebtClaimableWhilePaused() public {
        uint256 id = _buy(alice, 1, 0);
        _buy(DEV, 3, 21);
        _submit(id, 10, keccak256("alice"));
        uint256 epoch = arcade.currentEpoch();
        uint256 pot = (E + 10 * E) / 2;
        uint256 aliceBefore = token.balanceOf(alice);
        uint256 supplyBefore = token.totalSupply();

        token.configureFault(alice, 3);
        VM.warp(arcade.epochEnd(epoch));
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == epoch + 1 && arcade.weekOf(epoch).settled, "queue advanced");
        require(arcade.unpaid(alice) == pot && arcade.liabilities() == pot, "full debt recorded");
        require(token.balanceOf(address(arcade)) == pot, "debt fully funded");
        require(token.balanceOf(alice) == aliceBefore && token.totalSupply() == supplyBefore, "payout rolled back");
        require(arcade.absorbDonations() == 0, "debt is not a donation");

        VM.expectRevert(RunArcade.TokenSupplyChanged.selector);
        arcade.claim(alice);
        require(arcade.unpaid(alice) == pot && arcade.liabilities() == pot, "debt kept after failed claim");

        token.configureFault(address(0), 0);
        arcade.setPurchasesPaused(true);
        VM.prank(bob);
        require(arcade.claim(alice) == pot, "claim amount");
        require(token.balanceOf(alice) == aliceBefore + pot && token.balanceOf(bob) == 0, "only winner paid");
        require(arcade.unpaid(alice) == 0 && arcade.liabilities() == 0, "cleared");
        require(token.balanceOf(address(arcade)) == 0, "no residue");
    }

    /// @dev Donations are credited exactly once to the current week; an empty week rolls donation and
    ///      jackpot forward; later weeks settle in order and a later winner receives the rolled total.
    function test_DonationRolloverAndLaterWeekProgress() public {
        uint256 epoch = arcade.currentEpoch();
        _buy(DEV, 2, 1);
        token.mint(address(arcade), 3 * E);
        require(arcade.absorbDonations() == 3 * E, "donation absorbed");
        require(arcade.absorbDonations() == 0, "absorbed once");
        uint256 firstPot = 5 * E / 2 + 3 * E;
        require(arcade.weekOf(epoch).pot == firstPot && arcade.liabilities() == firstPot, "week pot");

        // two empty weeks roll forward; settlement is permissionless and in order
        VM.warp(arcade.epochEnd(epoch + 1) + 1);
        VM.prank(bob);
        arcade.settle();
        require(arcade.weekOf(epoch + 1).pot == firstPot && arcade.weekOf(epoch).pot == 0, "rolled once");
        VM.prank(bob);
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == epoch + 2 && arcade.weekOf(epoch + 2).pot == firstPot, "rolled twice");
        require(arcade.liabilities() == firstPot && token.balanceOf(address(arcade)) == firstPot, "rollover funded");

        // later week: purchase + score + pause; settlement and payout still happen
        uint256 id = _buy(alice, 1, 0);
        _submit(id, 3, keccak256("later"));
        arcade.setPurchasesPaused(true);
        uint256 total = firstPot + E / 2;
        uint256 aliceBefore = token.balanceOf(alice);
        VM.warp(arcade.epochEnd(epoch + 2));
        arcade.settle();
        require(token.balanceOf(alice) == aliceBefore + total, "later winner receives rolled total");
        require(arcade.liabilities() == 0 && token.balanceOf(address(arcade)) == 0, "fully paid");
        require(token.balanceOf(SINK) == (5 * E + E) / 4, "sink only from purchases");
    }
}
