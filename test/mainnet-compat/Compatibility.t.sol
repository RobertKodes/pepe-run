// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";

interface CompatVM {
    function addr(uint256 key) external returns (address);
    function sign(uint256 key, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function prank(address sender) external;
    function warp(uint256 time) external;
    function expectRevert(bytes4 selector) external;
    function envUint(string calldata name) external view returns (uint256);
    function envBytes32(string calldata name) external view returns (bytes32);
    function getNonce(address account) external view returns (uint64);
}

interface ApproveToken is IArcadeToken {
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address holder, address spender) external view returns (uint256);
}

// Only the offline test deploys this token. Its short-credit path returns success.
contract ShortCreditFixture is ApproveToken {
    uint256 public constant totalSupply = 20 ether;
    uint8 public constant decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public shortCredit;

    constructor(address buyer) {
        balanceOf[buyer] = totalSupply;
    }

    function setShortCredit(bool value) external {
        shortCredit = value;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        uint256 credit = shortCredit ? amount / 2 : amount;
        balanceOf[to] += credit;
        balanceOf[address(1)] += amount - credit;
        return true;
    }
}

abstract contract Compatibility {
    event log_named_uint(string key, uint256 value);

    CompatVM internal constant VM = CompatVM(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant IMD = 0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7;
    address internal constant SINK = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;
    uint256 internal constant ADMISSION = uint256(keccak256("e5 compatibility admission test only"));
    uint256 internal constant SCORE = uint256(keccak256("e5 compatibility score test only"));
    uint256 internal constant REPLAY = uint256(keccak256("e5 compatibility replay test only"));
    ApproveToken internal token;
    RunVerifier internal verifier;
    RunArcade internal arcade;
    address internal buyer;
    address internal relayer;
    uint256 internal nonce;

    function _actor(uint256 key) internal returns (address actor) {
        actor = VM.addr(key);
        require(actor.code.length == 0 && VM.getNonce(actor) == 0, "actor already in use");
    }

    function _deploy() internal {
        relayer = _actor(uint256(keccak256("e5 compatibility relayer test only")));
        uint256 start = gasleft();
        verifier = new RunVerifier();
        emit log_named_uint("deployVerifier", start - gasleft());
        start = gasleft();
        arcade = new RunArcade(verifier, address(this), token);
        emit log_named_uint("deployArcade", start - gasleft());
        arcade.configureRoles(_actor(ADMISSION), _actor(SCORE), _actor(REPLAY));
        require(address(arcade.IMD()) == address(token) && arcade.rolesConfigured(), "configuration");
        require(arcade.SINK() == SINK && arcade.DEV() == DEV && token.decimals() == 18, "economics");
    }

    function _sign(uint256 key, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _admission(uint8 action, uint256 sku) internal returns (RunVerifier.Admission memory a, bytes memory sig) {
        ++nonce;
        a = RunVerifier.Admission(
            buyer, action, sku, arcade.currentEpoch(), nonce, block.timestamp + 300, arcade.RULES_HASH(),
            keccak256("local terms"), keccak256("local policy"), keccak256(abi.encode(nonce))
        );
        VM.prank(address(arcade));
        sig = _sign(ADMISSION, verifier.admissionDigest(a));
    }

    function _buy(uint8 action, uint256 sku, uint256 price, string memory gasLabel) internal returns (uint256 id) {
        require(arcade.priceOf(action) == price, "price");
        (RunVerifier.Admission memory a, bytes memory sig) = _admission(action, sku);
        uint256 payer = token.balanceOf(buyer);
        uint256 sink = token.balanceOf(SINK);
        uint256 dev = token.balanceOf(DEV);
        uint256 ledger = token.balanceOf(address(arcade));
        uint256 pot = arcade.weekOf(a.epoch).pot;
        uint256 debt = arcade.liabilities();
        uint256 supply = token.totalSupply();
        VM.prank(buyer);
        require(token.approve(address(arcade), price), "approve");
        require(token.allowance(buyer, address(arcade)) == price, "allowance");
        VM.prank(buyer);
        uint256 start = gasleft();
        id = arcade.purchase(a, sig);
        emit log_named_uint(gasLabel, start - gasleft());
        require(token.balanceOf(buyer) == payer - price && token.allowance(buyer, address(arcade)) == 0, "debit");
        require(token.balanceOf(SINK) == sink + price / 4 && token.balanceOf(DEV) == dev + price / 4, "recipients");
        require(token.balanceOf(address(arcade)) == ledger + price / 2, "ledger");
        require(arcade.weekOf(a.epoch).pot == pot + price / 2 && arcade.liabilities() == debt + price / 2, "pot");
        require(token.totalSupply() == supply, "purchase supply");
    }

    function _assertPaused(uint8 action, uint256 sku) internal {
        (RunVerifier.Admission memory a, bytes memory sig) = _admission(action, sku);
        VM.expectRevert(RunArcade.PurchasesPaused.selector);
        VM.prank(buyer);
        arcade.purchase(a, sig);
        require(!arcade.nonceUsed(buyer, a.nonce), "paused purchase consumed nonce");
    }

    function _score(uint256 id) internal {
        RunArcade.Entry memory e = arcade.entryOf(id);
        RunVerifier.Score memory s = RunVerifier.Score(
            buyer, bytes32(id), e.epoch, 7, e.royal, e.seedCommitment, e.rulesHash,
            keccak256("local accounting score"), block.timestamp + 300
        );
        VM.prank(address(arcade));
        bytes32 digest = verifier.scoreDigest(s);
        bytes memory first = _sign(SCORE, digest);
        bytes memory second = _sign(REPLAY, digest);
        VM.prank(relayer);
        arcade.submitScore(s, first, second);
        require(arcade.weekOf(e.epoch).bestEntryId == id, "score missing");
    }

    function _settle(string memory gasLabel) internal {
        uint256 epoch = arcade.currentEpoch();
        VM.warp(arcade.epochEnd(epoch));
        VM.prank(relayer);
        uint256 start = gasleft();
        require(arcade.settle() == epoch, "settlement epoch");
        emit log_named_uint(gasLabel, start - gasleft());
        require(arcade.weekOf(epoch).settled && arcade.weekOf(epoch).pot == 0, "week not closed");
        require(arcade.nextUnsettledEpoch() == epoch + 1, "queue not advanced");
    }

    function _ordinaryLifecycle() internal {
        _buy(2, 20, 5 ether, "skin");
        _buy(3, 21, 10 ether, "royal");
        uint256 id = _buy(1, 20, 1 ether, "entry");
        require(arcade.ownsSkin(buyer, 20) && arcade.entryOf(id).royal && arcade.entryOf(id).skin == 20, "inventory");
        (RunVerifier.Admission memory a, bytes memory sig) = _admission(3, 21);
        VM.expectRevert(RunArcade.RoyalActive.selector);
        VM.prank(buyer);
        arcade.purchase(a, sig);
        arcade.setPurchasesPaused(true);
        _assertPaused(1, 20);
        _assertPaused(2, 19);
        _assertPaused(3, 21);
        _score(id);
        uint256 before = token.balanceOf(buyer);
        uint256 supply = token.totalSupply();
        uint256 relayerBefore = token.balanceOf(relayer);
        _settle("settle");
        require(token.balanceOf(buyer) == before + 8 ether && token.balanceOf(address(arcade)) == 0, "payout");
        require(arcade.unpaid(buyer) == 0 && arcade.liabilities() == 0 && token.totalSupply() == supply, "accounting");
        require(token.balanceOf(relayer) == relayerBefore, "relayer paid");
        require(arcade.purchasesPaused() && !arcade.royalActive(buyer) && arcade.ownsSkin(buyer, 20), "new week");
        arcade.setPurchasesPaused(false);
        _buy(1, 20, 1 ether, "resumedEntry");
        require(!arcade.entryOf(id + 1).royal, "expired Royal carried over");
    }
}

contract IMDForkTest is Compatibility {
    address internal constant HOLDER = 0x4e0fA57Bde726079356537E2F34d671E9F41ADbc;

    function test_RealIMDPurchasesAndPayout() external {
        require(block.chainid == 1 && block.number == VM.envUint("IMD_PIN_BLOCK"), "wrong fork");
        require(block.timestamp == VM.envUint("IMD_PIN_TIMESTAMP"), "wrong timestamp");
        require(blockhash(block.number - 1) == VM.envBytes32("IMD_PIN_PARENT"), "wrong fork parent");
        require(IMD.codehash == VM.envBytes32("IMD_PIN_RUNTIME"), "wrong token runtime");
        token = ApproveToken(IMD);
        require(token.totalSupply() == VM.envUint("IMD_PIN_SUPPLY"), "wrong token supply");
        buyer = _actor(uint256(keccak256("e5 compatibility buyer test only")));
        uint256 holderBefore = token.balanceOf(HOLDER);
        uint256 buyerBefore = token.balanceOf(buyer);
        require(holderBefore >= 20 ether && buyerBefore == 0, "fork funding unavailable");
        VM.prank(HOLDER);
        require(token.transfer(buyer, 20 ether), "holder funding");
        require(token.balanceOf(HOLDER) == holderBefore - 20 ether && token.balanceOf(buyer) == 20 ether, "funding delta");
        require(token.totalSupply() == VM.envUint("IMD_PIN_SUPPLY"), "funding supply");
        _deploy();
        _ordinaryLifecycle();
    }
}

contract IMDFixtureTest is Compatibility {
    function setUp() external {
        VM.warp(331_200 + 2950 * 604_800 + 3600);
        buyer = _actor(uint256(keccak256("e5 compatibility buyer test only")));
        token = new ShortCreditFixture(buyer);
    }

    function test_FixturePurchasesAndPayout() external {
        _deploy();
        _ordinaryLifecycle();
    }

    function test_FixtureDeferredPayoutAndRetryWhilePaused() external {
        _deploy();
        uint256 id = _buy(1, 0, 1 ether, "entry");
        arcade.setPurchasesPaused(true);
        _score(id);
        ShortCreditFixture(address(token)).setShortCredit(true);
        uint256 before = token.balanceOf(buyer);
        _settle("deferredSettle");
        require(token.balanceOf(buyer) == before && token.balanceOf(address(1)) == 0, "partial delivery persisted");
        require(arcade.unpaid(buyer) == 0.5 ether && arcade.liabilities() == 0.5 ether, "debt");
        require(token.balanceOf(address(arcade)) == 0.5 ether && arcade.absorbDonations() == 0, "backing");
        VM.expectRevert(RunArcade.TokenTransferFailed.selector);
        VM.prank(relayer);
        arcade.claim(buyer);
        require(arcade.unpaid(buyer) == 0.5 ether && arcade.liabilities() == 0.5 ether, "failed retry");
        ShortCreditFixture(address(token)).setShortCredit(false);
        VM.prank(relayer);
        uint256 start = gasleft();
        require(arcade.claim(buyer) == 0.5 ether, "claim amount");
        emit log_named_uint("claim", start - gasleft());
        require(token.balanceOf(buyer) == before + 0.5 ether && token.balanceOf(relayer) == 0, "claim recipient");
        require(arcade.unpaid(buyer) == 0 && arcade.liabilities() == 0 && token.balanceOf(address(arcade)) == 0, "cleared");
        require(arcade.purchasesPaused() && token.totalSupply() == 20 ether, "pause and supply");
    }
}
