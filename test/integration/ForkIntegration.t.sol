// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunArcadeTestCase, ITestArcadeToken} from "../arcade/RunArcade.t.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {RunVerifier} from "../../src/RunVerifier.sol";

contract RunArcadeIntegrationForkTest is RunArcadeTestCase {
    uint256 private constant PINNED_BLOCK = 26_511_406;
    bytes32 private constant IMD_CODEHASH = 0x79a1ae149d27d4aae006d4dd75cb834222c9623799bbf34359428aaf66fec3bf;
    address private constant HOLDER = 0x4e0fA57Bde726079356537E2F34d671E9F41ADbc;
    ITestArcadeToken private constant TOKEN = ITestArcadeToken(IMD);
    uint256 private admissionFixtureKey;
    uint256 private scoreFixtureKey;
    uint256 private replayFixtureKey;

    function testPinnedIMDPurchaseToSettlement() external {
        string memory rpc = VM.envOr("IMD_FORK_RPC", string(""));
        require(bytes(rpc).length != 0, "Archive RPC required");
        VM.createSelectFork(rpc, PINNED_BLOCK);
        require(block.chainid == 1 && block.number == PINNED_BLOCK, "fork identity");
        require(IMD.codehash == IMD_CODEHASH && TOKEN.decimals() == 18, "IMD identity");

        // These deterministically derived keys exist only in the fork fixture. Historical
        // hard-coded keys used by the earlier check can carry EIP-7702 delegation code.
        admissionFixtureKey = _fixtureKey("admission");
        scoreFixtureKey = _fixtureKey("score");
        replayFixtureKey = _fixtureKey("replay");
        alice = VM.addr(_fixtureKey("buyer"));
        verifier = new RunVerifier();
        arcade = new RunArcade(verifier, VM.addr(admissionFixtureKey),
            VM.addr(scoreFixtureKey), VM.addr(replayFixtureKey), TOKEN);
        uint256 epoch = arcade.currentEpoch();
        uint256 supply = TOKEN.totalSupply();
        uint256 initialBuyer = TOKEN.balanceOf(alice);
        uint256 initialSink = TOKEN.balanceOf(SINK);
        uint256 initialDeveloper = TOKEN.balanceOf(DEV);
        uint256 initialHolder = TOKEN.balanceOf(HOLDER);

        VM.prank(HOLDER);
        require(TOKEN.transfer(alice, 16 * E), "historical holder transfer");
        require(TOKEN.balanceOf(HOLDER) == initialHolder - 16 * E, "holder debit");

        _buyFixture(2, 7, 5 * E);
        _buyFixture(3, 21, 10 * E);
        uint256 id = _buyFixture(1, 7, E);
        require(arcade.ownsSkin(alice, 7) && arcade.entryOf(id).royal, "Royal and skin");
        require(arcade.weekOf(epoch).pot == 8 * E && arcade.liabilities() == 8 * E, "weekly liability");
        require(TOKEN.balanceOf(address(arcade)) == 8 * E && TOKEN.balanceOf(alice) == initialBuyer, "purchase split");
        require(TOKEN.balanceOf(SINK) == initialSink + 4 * E, "sink split");
        require(TOKEN.balanceOf(DEV) == initialDeveloper + 4 * E, "developer split");
        require(TOKEN.totalSupply() == supply, "purchase totalSupply");

        RunVerifier.Score memory score = _score(id, 1234);
        arcade.submitScore(score, _sigScore(score, scoreFixtureKey), _sigScore(score, replayFixtureKey));
        require(arcade.weekOf(epoch).bestEntryId == id && arcade.weekOf(epoch).bestMeters == 1234, "verified leader");
        _toEnd(epoch);
        require(arcade.settle() == epoch && arcade.weekOf(epoch).settled && arcade.liabilities() == 0, "settlement");
        require(TOKEN.balanceOf(alice) == initialBuyer + 8 * E && TOKEN.balanceOf(address(arcade)) == 0, "full pot");
        require(TOKEN.balanceOf(SINK) == initialSink + 4 * E && TOKEN.balanceOf(DEV) == initialDeveloper + 4 * E, "settlement split invariants");
        require(TOKEN.totalSupply() == supply, "settlement totalSupply");
        require(arcade.ownsSkin(alice, 7) && !arcade.royalActive(alice), "expiry and persistence");
    }

    function _fixtureKey(string memory role) private returns (uint256) {
        for (uint256 salt; salt < 16; ++salt) {
            // Use 128 bits to stay strictly below the secp256k1 order.
            uint256 key = uint128(uint256(keccak256(abi.encode("PEPE RUN fork fixture", role, block.number, salt))));
            if (key == 0) continue;
            address signer = VM.addr(key);
            if (signer != SINK && signer != DEV && signer.code.length == 0) return key;
        }
        revert("No code-free fixture signer");
    }

    function _buyFixture(uint8 action, uint256 sku, uint256 price) private returns (uint256) {
        require(arcade.priceOf(action) == price, "immutable price");
        RunVerifier.Admission memory admission = _adm(alice, action, sku);
        bytes memory sig = _signAdm(admission, admissionFixtureKey);
        VM.prank(alice);
        require(TOKEN.approve(address(arcade), price), "approval");
        VM.prank(alice);
        return arcade.purchase(admission, sig);
    }
}
