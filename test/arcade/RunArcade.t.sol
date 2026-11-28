// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "../../src/RunVerifier.sol";
import {RunArcade} from "../../src/RunArcade.sol";
import {IArcadeToken} from "../../src/arcade/IArcadeToken.sol";
import {deployArcade} from "../launch/ArcadeDeploy.sol";

interface Vm {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function chainId(uint256) external;
    function warp(uint256) external;
    function roll(uint256) external;
    function prank(address) external;
    function etch(address, bytes calldata) external;
    function expectRevert(bytes4) external;
    function envOr(string calldata, string calldata) external returns (string memory);
    function createSelectFork(string calldata, uint256) external returns (uint256);
}

interface ITestArcadeToken is IArcadeToken {
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @dev Test double etched at the IMD address for offline mainnet unit tests.
contract MockIMD {
    enum Mode {
        Honest,
        CollectionFee,
        PayerSurcharge,
        ShortSinkPayment,
        ShortDeveloperPayment,
        MintOnCollection,
        MintOnSinkPayment,
        MintOnDeveloperPayment,
        MintOnSettlementPayment,
        FalseCollection,
        FalsePayment,
        Reenter
    }

    address private constant SINK = 0x000000000000000000000000000000000000dEaD;
    address private constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    Mode public mode;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterOk;
    bytes4 public reenterErr;

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function setMode(Mode m) external {
        mode = m;
    }

    function setReenter(address t, bytes calldata d) external {
        reenterTarget = t;
        reenterData = d;
    }

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
        totalSupply += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        if (mode == Mode.FalsePayment) return false;
        if ((mode == Mode.ShortSinkPayment && to == SINK) || (mode == Mode.ShortDeveloperPayment && to == DEV)) {
            _move(msg.sender, to, a - 1);
            _move(msg.sender, address(this), 1);
        } else {
            _move(msg.sender, to, a);
        }
        if (
            (mode == Mode.MintOnSinkPayment && to == SINK) || (mode == Mode.MintOnDeveloperPayment && to == DEV)
                || (mode == Mode.MintOnSettlementPayment && to != SINK && to != DEV)
        ) {
            _mintSupplyUnit();
        }
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        if (mode == Mode.FalseCollection) return false;
        allowance[f][msg.sender] -= a;
        if (mode == Mode.Reenter) {
            (bool ok, bytes memory ret) = reenterTarget.call(reenterData);
            reenterOk = ok;
            reenterErr = bytes4(ret);
        }
        if (mode == Mode.CollectionFee) {
            _move(f, to, a - 1);
            _move(f, address(this), 1);
        } else {
            _move(f, to, a);
        }
        if (mode == Mode.PayerSurcharge) _move(f, address(this), 1);
        if (mode == Mode.MintOnCollection) _mintSupplyUnit();
        return true;
    }

    function _mintSupplyUnit() private {
        totalSupply += 1;
        balanceOf[address(this)] += 1;
    }

    function _move(address f, address t, uint256 a) private {
        balanceOf[f] -= a;
        balanceOf[t] += a;
    }
}

/// @dev CR-01 reproduction: same ABI and RULES_HASH as RunVerifier, but accepts every signature.
contract PermissiveVerifier {
    bytes32 public constant RULES_HASH = 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338;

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

/// @dev Lookalike with alternate rules.
contract OtherRulesVerifier {
    bytes32 public constant RULES_HASH = keccak256("peperun-physics/999");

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

/// @dev Lookalike that keeps every RunVerifier function and rule but adds one byte of extra behaviour.
contract ExtendedVerifier is RunVerifier {
    function extra() external pure returns (uint256) {
        return 1;
    }
}

abstract contract RunArcadeTestCase {
    Vm internal constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant IMD = 0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7;
    address internal constant SINK = 0x000000000000000000000000000000000000dEaD;
    address internal constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;
    uint256 internal authKey = 0xA11CE;
    uint256 internal scoreKey = 0x5C0A;
    uint256 internal replayKey = 0xB0B;
    uint256 internal aliceKey = 0xA1;
    uint256 internal constant E = 1e18;
    bytes32 internal constant RULES = 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338;
    bytes32 internal constant TERMS = keccak256("terms");
    bytes32 internal constant POLICY = keccak256("policy");

    RunVerifier internal verifier;
    RunArcade internal arcade;
    address internal alice;
    uint256 internal nonceCounter;

    // ------------------------------------------------------------ helpers
    function _adm(address w, uint8 action, uint256 sku) internal returns (RunVerifier.Admission memory a) {
        uint256 n = ++nonceCounter;
        a = RunVerifier.Admission(
            w,
            action,
            sku,
            arcade.currentEpoch(),
            n,
            block.timestamp + 600,
            RULES,
            TERMS,
            POLICY,
            keccak256(abi.encode("seed", n))
        );
    }

    function _signAdm(RunVerifier.Admission memory a, uint256 key) internal returns (bytes memory) {
        VM.prank(address(arcade));
        bytes32 d = verifier.admissionDigest(a);
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, d);
        return abi.encodePacked(r, s, v);
    }

    function _score(uint256 id, uint256 meters) internal view returns (RunVerifier.Score memory s) {
        RunArcade.Entry memory e = arcade.entryOf(id);
        s = RunVerifier.Score(
            e.wallet,
            bytes32(id),
            e.epoch,
            meters,
            e.royal,
            e.seedCommitment,
            e.rulesHash,
            keccak256(abi.encode(id, meters)),
            block.timestamp + 600
        );
    }

    function _sigScore(RunVerifier.Score memory s, uint256 key) internal returns (bytes memory) {
        VM.prank(address(arcade));
        bytes32 d = verifier.scoreDigest(s);
        (uint8 v, bytes32 r, bytes32 sg) = VM.sign(key, d);
        return abi.encodePacked(r, sg, v);
    }

    function _submit(uint256 id, uint256 meters) internal {
        RunVerifier.Score memory s = _score(id, meters);
        arcade.submitScore(s, _sigScore(s, scoreKey), _sigScore(s, replayKey));
    }

    function _toEnd(uint256 epoch) internal {
        VM.warp(arcade.epochEnd(epoch));
    }
}

contract RunArcadeTest is RunArcadeTestCase {
    uint256 internal constant EPOCH = 2900;
    MockIMD internal token;
    address internal authority;
    address internal scoreAuthority;
    address internal replay;
    address internal bob;

    function setUp() public {
        VM.chainId(1);
        VM.warp(331_200 + EPOCH * 604_800 + 100);
        VM.etch(IMD, type(MockIMD).runtimeCode);
        token = MockIMD(IMD);
        verifier = new RunVerifier();
        authority = VM.addr(authKey);
        scoreAuthority = VM.addr(scoreKey);
        replay = VM.addr(replayKey);
        alice = VM.addr(aliceKey);
        bob = address(0xB0B0);
        arcade = deployArcade(verifier, address(this), authority, scoreAuthority, replay, IArcadeToken(IMD));
        token.mint(alice, 1000 * E);
        token.mint(bob, 1000 * E);
    }

    function _buy(address w, uint8 action, uint256 sku) internal returns (uint256 id) {
        RunVerifier.Admission memory a = _adm(w, action, sku);
        bytes memory sig = _signAdm(a, authKey);
        uint256 price = arcade.priceOf(action);
        VM.prank(w);
        token.approve(address(arcade), price);
        VM.prank(w);
        id = arcade.purchase(a, sig);
    }

    function _conserved() internal view {
        require(token.balanceOf(address(arcade)) >= arcade.liabilities(), "conservation");
    }

    // ------------------------------------------------------------ deployment / roles
    function testConstantsAndRoles() public view {
        require(address(arcade.IMD()) == IMD && arcade.DEV() == DEV && arcade.SINK() == SINK);
        require(
            arcade.ADMISSION_AUTHORITY() == authority && arcade.SCORE_AUTHORITY() == scoreAuthority
                && arcade.REPLAY_VERIFIER() == replay
        );
        require(arcade.UNIT() == 1e18 && arcade.GENESIS_EPOCH() == EPOCH);
        require(arcade.RULES_HASH() == RULES && arcade.RULES_HASH() == verifier.RULES_HASH());
        require(arcade.RUNTIME_TICK_CAP() == 432_000 && arcade.ENGINE_MAX_SPEED_MM_PER_SECOND() == 18_000);
        require(arcade.MAX_SCORE_METERS() == 129_600, "score ceiling derivation");
    }

    // ------------------------------------------------------------ CR-01 verifier identity
    function testCR01PermissiveVerifierWouldAdmitUnsigned() public {
        // Reproduce the impact: if the ledger's verifier code were permissive, unsigned admissions and
        // scores would be accepted. Etching simulates such a verifier; the constructor now prevents it.
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        VM.etch(address(verifier), type(PermissiveVerifier).runtimeCode);
        VM.prank(alice);
        token.approve(address(arcade), E);
        VM.prank(alice);
        uint256 id = arcade.purchase(a, "");
        RunVerifier.Score memory s = _score(id, 129_600);
        arcade.submitScore(s, "", "");
        require(arcade.weekOf(EPOCH).bestEntryId == id, "permissive verifier admitted unsigned data");
    }

    function testConstructorRejectsPermissiveVerifier() public {
        RunVerifier p = RunVerifier(address(new PermissiveVerifier()));
        {
            RunArcade _cfg = new RunArcade(p, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.VerifierIdentity.selector);
            _cfg.configureRoles(authority, scoreAuthority, replay);
        }
    }

    function testConstructorRejectsLookalikeRules() public {
        RunVerifier p = RunVerifier(address(new OtherRulesVerifier()));
        {
            RunArcade _cfg = new RunArcade(p, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.VerifierIdentity.selector);
            _cfg.configureRoles(authority, scoreAuthority, replay);
        }
    }

    function testConstructorRejectsExtendedLookalikeCode() public {
        ExtendedVerifier x = new ExtendedVerifier();
        require(x.RULES_HASH() == RULES, "same rules");
        {
            RunArcade _cfg = new RunArcade(RunVerifier(address(x)), address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.VerifierIdentity.selector);
            _cfg.configureRoles(authority, scoreAuthority, replay);
        }
    }

    function testConstructorAcceptsExactVerifierRuntime() public {
        require(address(verifier).codehash == keccak256(type(RunVerifier).runtimeCode), "exact runtime");
        RunArcade other = deployArcade(verifier, address(this), authority, scoreAuthority, replay, IArcadeToken(IMD));
        require(address(other.VERIFIER()) == address(verifier));
    }

    function testUnsignedAdmissionAndScoreRejected() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        VM.prank(alice);
        token.approve(address(arcade), E);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, "");
        bytes memory zero = new bytes(65);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, zero);
        require(arcade.lastEntryId() == 0 && token.balanceOf(alice) == 1000 * E, "nothing admitted");
        uint256 id = _buy(alice, 1, 0);
        RunVerifier.Score memory s = _score(id, 100);
        bytes memory good = _sigScore(s, scoreKey);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, "", "");
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, good, "");
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, good, zero);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, good, good);
        require(!arcade.entryOf(id).scored && arcade.weekOf(EPOCH).bestEntryId == 0, "no score");
    }

    // ------------------------------------------------------------ CR-04 seed commitment uniqueness
    function testCR04ReusedSeedCommitmentRejectedAtomically() public {
        uint256 id = _buy(alice, 1, 0);
        bytes32 c = arcade.entryOf(id).seedCommitment;
        require(arcade.seedCommitmentUsed(c), "recorded");
        RunVerifier.Admission memory a = _adm(bob, 1, 0);
        a.seedCommitment = c; // fresh nonce, other wallet, validly signed, reused commitment
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(bob);
        token.approve(address(arcade), E);
        uint256 potBefore = arcade.weekOf(EPOCH).pot;
        uint256 sinkBefore = token.balanceOf(SINK);
        uint256 devBefore = token.balanceOf(DEV);
        VM.prank(bob);
        VM.expectRevert(RunArcade.SeedCommitmentUsed.selector);
        arcade.purchase(a, sig);
        require(arcade.lastEntryId() == id && !arcade.nonceUsed(bob, a.nonce), "admission rolled back");
        require(token.balanceOf(bob) == 1000 * E && token.allowance(bob, address(arcade)) == E, "payer rolled back");
        require(arcade.weekOf(EPOCH).pot == potBefore && arcade.liabilities() == potBefore, "pot rolled back");
        require(token.balanceOf(SINK) == sinkBefore && token.balanceOf(DEV) == devBefore, "payouts rolled back");
        require(token.totalSupply() == 2000 * E, "supply");
        // Same wallet reuse is rejected too.
        RunVerifier.Admission memory b = _adm(alice, 1, 0);
        b.seedCommitment = c;
        bytes memory sigB = _signAdm(b, authKey);
        VM.prank(alice);
        token.approve(address(arcade), E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.SeedCommitmentUsed.selector);
        arcade.purchase(b, sigB);
    }

    function testRejectedTransferDoesNotConsumeSeedCommitment() public {
        token.setMode(MockIMD.Mode.FalsePayment);
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.TokenTransferFailed.selector);
        arcade.purchase(a, sig);
        require(!arcade.seedCommitmentUsed(a.seedCommitment), "commitment rolled back");
    }

    function testSkinAndRoyalDoNotConsumeSeedCommitment() public {
        RunVerifier.Admission memory a = _adm(alice, 2, 3);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), 5 * E);
        VM.prank(alice);
        arcade.purchase(a, sig);
        require(!arcade.seedCommitmentUsed(a.seedCommitment), "skin does not record");
    }

    function testRejectsBadRoles() public {
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(authority, authority, replay);
        }
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(authority, scoreAuthority, scoreAuthority);
        }
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(address(0), scoreAuthority, replay);
        }
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(authority, DEV, replay);
        }
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(authority, SINK, replay);
        }
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(authority, scoreAuthority, DEV);
        }
        {
            RunArcade _cfg = new RunArcade(verifier, address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(address(verifier), scoreAuthority, replay);
        }
        {
            RunArcade _cfg = new RunArcade(RunVerifier(address(0x1234)), address(this), IArcadeToken(IMD));
            VM.expectRevert(RunArcade.InvalidRoles.selector);
            _cfg.configureRoles(authority, scoreAuthority, replay);
        }
    }

    function testMainnetRejectsAlternateToken() public {
        IArcadeToken alternate = IArcadeToken(address(new MockIMD()));
        VM.expectRevert(RunArcade.InvalidToken.selector);
        new RunArcade(verifier, address(this), alternate);
    }

    function testSepoliaAcceptsAlternateToken() public {
        VM.chainId(11_155_111);
        IArcadeToken alternate = IArcadeToken(address(new MockIMD()));
        RunArcade sepoliaArcade = deployArcade(verifier, address(this), authority, scoreAuthority, replay, alternate);
        require(sepoliaArcade.IMD() == alternate && sepoliaArcade.UNIT() == E);
    }

    function testNoAdminSurface() public {
        // No owner/withdraw/sweep/upgrade selectors exist; calls fall through to revert.
        bytes4[5] memory sels = [
            bytes4(keccak256("renounceOwnership()")),
            bytes4(keccak256("withdraw(uint256)")),
            bytes4(keccak256("transferOwnership(address)")),
            bytes4(keccak256("upgradeTo(address)")),
            bytes4(keccak256("setWinner(uint256,uint256)"))
        ];
        for (uint256 i; i < sels.length; i++) {
            (bool ok,) = address(arcade).call(abi.encodePacked(sels[i]));
            require(!ok, "admin selector");
        }
    }

    // ------------------------------------------------------------ prices / distribution
    function testAllPricesExactSplit() public {
        uint8[3] memory acts = [uint8(1), 2, 3];
        uint256[3] memory skus = [uint256(0), 7, 21];
        uint256[3] memory prices = [E, 5 * E, 10 * E];
        uint256 pot;
        for (uint256 i; i < 3; i++) {
            uint256 s0 = token.totalSupply();
            uint256 d0 = token.balanceOf(DEV);
            uint256 sink0 = token.balanceOf(SINK);
            uint256 a0 = token.balanceOf(alice);
            _buy(alice, acts[i], skus[i]);
            require(a0 - token.balanceOf(alice) == prices[i], "price");
            require(token.totalSupply() == s0, "supply");
            require(token.balanceOf(SINK) - sink0 == prices[i] / 4, "sink");
            require(token.balanceOf(DEV) - d0 == prices[i] / 4, "dev");
            pot += prices[i] / 2;
            require(token.balanceOf(address(arcade)) == pot && arcade.weekOf(EPOCH).pot == pot, "pot");
        }
        require(arcade.liabilities() == 8 * E);
    }

    function testDeveloperCanPurchase() public {
        token.mint(DEV, E);
        _buy(DEV, 1, 0);
        require(token.balanceOf(DEV) == E / 4 && token.balanceOf(SINK) == E / 4);
        require(arcade.liabilities() == E / 2);
    }

    function _expectPurchaseFailure(MockIMD.Mode mode, bytes4 err) internal {
        token.setMode(mode);
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), E);
        VM.prank(alice);
        VM.expectRevert(err);
        arcade.purchase(a, sig);

        require(arcade.lastEntryId() == 0 && !arcade.nonceUsed(alice, a.nonce), "admission rolled back");
        require(arcade.liabilities() == 0 && arcade.weekOf(EPOCH).pot == 0, "pot rolled back");
        require(token.totalSupply() == 2000 * E && token.balanceOf(alice) == 1000 * E, "debit rolled back");
        require(token.allowance(alice, address(arcade)) == E, "allowance rolled back");
        require(token.balanceOf(address(arcade)) == 0, "contract balance rolled back");
        require(token.balanceOf(SINK) == 0 && token.balanceOf(DEV) == 0, "payouts rolled back");
    }

    function testFeeTokenReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.CollectionFee, RunArcade.TokenTransferFailed.selector);
    }

    function testPayerSurchargeReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.PayerSurcharge, RunArcade.TokenTransferFailed.selector);
    }

    function testShortSinkPaymentReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.ShortSinkPayment, RunArcade.TokenTransferFailed.selector);
    }

    function testShortDeveloperPaymentReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.ShortDeveloperPayment, RunArcade.TokenTransferFailed.selector);
    }

    function testSupplyChangeOnCollectionReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.MintOnCollection, RunArcade.TokenSupplyChanged.selector);
    }

    function testSupplyChangeOnSinkPaymentReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.MintOnSinkPayment, RunArcade.TokenSupplyChanged.selector);
    }

    function testSupplyChangeOnDeveloperPaymentReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.MintOnDeveloperPayment, RunArcade.TokenSupplyChanged.selector);
    }

    function testFalseTransferFromReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.FalseCollection, RunArcade.TokenTransferFailed.selector);
    }

    function testFalseTransferReverts() public {
        _expectPurchaseFailure(MockIMD.Mode.FalsePayment, RunArcade.TokenTransferFailed.selector);
    }

    function testReentrancyBlocked() public {
        token.setMode(MockIMD.Mode.Reenter);
        token.setReenter(address(arcade), abi.encodeCall(RunArcade.absorbDonations, ()));
        _buy(alice, 1, 0); // outer call completes; the nested call was refused
        require(!token.reenterOk() && token.reenterErr() == RunArcade.Reentrancy.selector, "reentered");
        token.setReenter(address(arcade), abi.encodeCall(RunArcade.settle, ()));
        _buy(bob, 1, 0);
        require(!token.reenterOk() && token.reenterErr() == RunArcade.Reentrancy.selector, "reentered settle");
    }

    // ------------------------------------------------------------ admission binding
    function testAdmissionMutationsAndReplay() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), 10 * E);

        RunVerifier.Admission memory m = _copy(a);
        m.rulesHash = keccak256("x");
        VM.prank(alice);
        VM.expectRevert(RunArcade.RulesHashMismatch.selector);
        arcade.purchase(m, sig);
        m = _copy(a);
        m.termsHash = 0;
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(m, sig);
        m = _copy(a);
        m.seedCommitment = 0;
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(m, sig);
        // wrong signer
        bytes memory bad = _signAdm(a, replayKey);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, bad);
        // wrong sender
        VM.prank(bob);
        VM.expectRevert(RunArcade.NotWallet.selector);
        arcade.purchase(a, sig);
        // high-s malleated signature
        bytes memory mal = _malleate(sig);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.purchase(a, mal);
        // ok then replay
        VM.prank(alice);
        arcade.purchase(a, sig);
        VM.prank(alice);
        VM.expectRevert(RunArcade.NonceUsed.selector);
        arcade.purchase(a, sig);
    }

    function testAdmissionExpiryInclusive() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), E);
        VM.warp(a.expiry + 1);
        VM.prank(alice);
        VM.expectRevert(RunVerifier.Expired.selector);
        arcade.purchase(a, sig);
        VM.warp(a.expiry);
        VM.prank(alice);
        arcade.purchase(a, sig);
    }

    function testWrongEpochAndCutoff() public {
        RunVerifier.Admission memory a = _adm(alice, 1, 0);
        a.epoch = EPOCH + 1;
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        VM.expectRevert(RunArcade.WrongEpoch.selector);
        arcade.purchase(a, sig);
        VM.warp(arcade.entryCutoff(EPOCH) - 1);
        _buy(alice, 1, 0);
        VM.warp(arcade.entryCutoff(EPOCH));
        a = _adm(alice, 1, 0);
        sig = _signAdm(a, authKey);
        VM.prank(alice);
        VM.expectRevert(RunArcade.EntriesClosed.selector);
        arcade.purchase(a, sig);
        a = _adm(alice, 3, 21);
        sig = _signAdm(a, authKey);
        VM.prank(alice);
        VM.expectRevert(RunArcade.EntriesClosed.selector);
        arcade.purchase(a, sig);
        _buy(alice, 2, 3); // skins remain purchasable until week end
        require(arcade.ownsSkin(alice, 3));
    }

    // ------------------------------------------------------------ inventory
    function testSkinsOnceAndBounds() public {
        for (uint256 s = 1; s <= 20; s++) {
            _buy(alice, 2, s);
        }
        for (uint256 s = 1; s <= 20; s++) {
            require(arcade.ownsSkin(alice, s));
        }
        require(!arcade.ownsSkin(bob, 5));
        RunVerifier.Admission memory a = _adm(alice, 2, 4);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), 5 * E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.AlreadyOwned.selector);
        arcade.purchase(a, sig);
        uint256[3] memory badSkus = [uint256(0), 21, 22];
        for (uint256 i; i < 3; i++) {
            a = _adm(bob, 2, badSkus[i]);
            sig = _signAdm(a, authKey);
            VM.prank(bob);
            token.approve(address(arcade), 5 * E);
            VM.prank(bob);
            VM.expectRevert(RunArcade.BadAction.selector);
            arcade.purchase(a, sig);
        }
        a = _adm(bob, 9, 0);
        sig = _signAdm(a, authKey);
        VM.prank(bob);
        VM.expectRevert(RunArcade.BadAction.selector);
        arcade.purchase(a, sig);
        // entry with unowned skin
        a = _adm(bob, 1, 5);
        sig = _signAdm(a, authKey);
        VM.prank(bob);
        token.approve(address(arcade), E);
        VM.prank(bob);
        VM.expectRevert(RunArcade.SkinNotOwned.selector);
        arcade.purchase(a, sig);
        uint256 id = _buy(alice, 1, 5);
        require(arcade.entryOf(id).skin == 5);
    }

    function testRoyalWeeklyNoStackingSnapshot() public {
        uint256 plain = _buy(alice, 1, 0);
        _buy(alice, 3, 21);
        require(arcade.royalActive(alice));
        RunVerifier.Admission memory a = _adm(alice, 3, 21);
        bytes memory sig = _signAdm(a, authKey);
        VM.prank(alice);
        token.approve(address(arcade), 10 * E);
        VM.prank(alice);
        VM.expectRevert(RunArcade.RoyalActive.selector);
        arcade.purchase(a, sig);
        a = _adm(alice, 3, 7);
        sig = _signAdm(a, authKey);
        VM.prank(alice);
        VM.expectRevert(RunArcade.BadAction.selector);
        arcade.purchase(a, sig);
        uint256 royalEntry = _buy(alice, 1, 0);
        require(!arcade.entryOf(plain).royal && arcade.entryOf(royalEntry).royal);
        // expires at week end; repurchase next week allowed
        VM.warp(arcade.epochEnd(EPOCH));
        require(!arcade.royalActive(alice));
        uint256 next = _buy(alice, 1, 0);
        require(!arcade.entryOf(next).royal);
        _buy(alice, 3, 21);
        require(arcade.royalActive(alice));
        // royal score must declare royal=true and shares the paid ranking
        VM.warp(arcade.epochStart(EPOCH) + 1000);
        RunVerifier.Score memory s = _score(royalEntry, 50);
        s.royal = false;
        bytes memory s1 = _sigScore(s, scoreKey);
        bytes memory s2 = _sigScore(s, replayKey);
        VM.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(s, s1, s2);
        _submit(royalEntry, 50);
        _submit(plain, 40);
        require(arcade.weekOf(EPOCH).bestEntryId == royalEntry);
    }

    function testEntryIdsMonotonic() public {
        for (uint256 i = 1; i <= 5; i++) {
            require(_buy(i % 2 == 0 ? bob : alice, 1, 0) == i);
        }
        require(arcade.lastEntryId() == 5);
        require(arcade.entryOf(3).entryBlock == block.number);
    }

    // ------------------------------------------------------------ scores
    function testScoreMutationsAndReplay() public {
        uint256 id = _buy(alice, 1, 0);
        RunVerifier.Score memory s = _score(id, 123);
        bytes memory a1 = _sigScore(s, scoreKey);
        bytes memory r1 = _sigScore(s, replayKey);
        RunVerifier.Score memory m = _copyS(s);
        m.distanceMeters = 124;
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(m, a1, r1);
        m = _copyS(s);
        m.replayHash = 0;
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(m, a1, r1);
        m = _copyS(s);
        m.seedCommitment = 0;
        VM.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(m, a1, r1);
        m = _copyS(s);
        m.rulesHash = 0;
        VM.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(m, a1, r1);
        m = _copyS(s);
        m.wallet = bob;
        VM.expectRevert(RunArcade.ScoreMismatch.selector);
        arcade.submitScore(m, a1, r1);
        m = _copyS(s);
        m.sessionId = bytes32(uint256(99));
        VM.expectRevert(RunArcade.UnknownEntry.selector);
        arcade.submitScore(m, a1, r1);
        bytes memory admissionKeyScore = _sigScore(s, authKey);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, admissionKeyScore, r1);
        VM.expectRevert(RunVerifier.InvalidSignature.selector); // same signer twice
        arcade.submitScore(s, a1, a1);
        VM.expectRevert(RunVerifier.InvalidSignature.selector); // swapped
        arcade.submitScore(s, r1, a1);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        arcade.submitScore(s, a1, _malleate(r1));
        arcade.submitScore(s, a1, r1);
        VM.expectRevert(RunArcade.AlreadyScored.selector);
        arcade.submitScore(s, a1, r1);
        require(arcade.entryOf(id).scored && arcade.weekOf(EPOCH).bestMeters == 123);
    }

    function testScoreDeadlineStrictBeforeClose() public {
        uint256 id = _buy(alice, 1, 0);
        uint256 id2 = _buy(bob, 1, 0);
        VM.warp(arcade.epochEnd(EPOCH) - 1);
        RunVerifier.Score memory s = _score(id, 10);
        bytes memory a1 = _sigScore(s, scoreKey);
        bytes memory r1 = _sigScore(s, replayKey);
        VM.warp(arcade.epochEnd(EPOCH)); // signature still within inclusive expiry, but week closed
        require(block.timestamp <= s.expiry);
        VM.expectRevert(RunArcade.ScoreAfterClose.selector);
        arcade.submitScore(s, a1, r1);
        VM.warp(arcade.epochEnd(EPOCH) - 1);
        arcade.submitScore(s, a1, r1);
        // expired score signature
        s = _score(id2, 10);
        s.expiry = block.timestamp - 1;
        a1 = _sigScore(s, scoreKey);
        r1 = _sigScore(s, replayKey);
        VM.expectRevert(RunVerifier.Expired.selector);
        arcade.submitScore(s, a1, r1);
    }

    function testScoreCeilingUsesRuntimeBounds() public {
        uint256 id = _buy(alice, 1, 0);
        RunVerifier.Score memory s = _score(id, arcade.MAX_SCORE_METERS() + 1);
        bytes memory scoreSig = _sigScore(s, scoreKey);
        bytes memory replaySig = _sigScore(s, replayKey);
        VM.expectRevert(RunArcade.ScoreTooHigh.selector);
        arcade.submitScore(s, scoreSig, replaySig);

        s = _score(id, arcade.MAX_SCORE_METERS());
        arcade.submitScore(s, _sigScore(s, scoreKey), _sigScore(s, replayKey));
        require(arcade.weekOf(EPOCH).bestMeters == arcade.MAX_SCORE_METERS());
    }

    function testTieLowerEntryWinsRegardlessOfOrder() public {
        uint256 a = _buy(alice, 1, 0);
        uint256 b = _buy(bob, 1, 0);
        _submit(b, 500);
        _submit(a, 500);
        require(arcade.weekOf(EPOCH).bestEntryId == a);
        uint256 c = _buy(bob, 1, 0);
        _submit(c, 499);
        require(arcade.weekOf(EPOCH).bestEntryId == a);
        uint256 d = _buy(bob, 1, 0);
        _submit(d, 501);
        require(arcade.weekOf(EPOCH).bestEntryId == d);
    }

    function testZeroMeterScoreStillWins() public {
        uint256 a = _buy(alice, 1, 0);
        _submit(a, 0);
        _toEnd(EPOCH);
        uint256 b0 = token.balanceOf(alice);
        arcade.settle();
        require(token.balanceOf(alice) - b0 == E / 2);
    }

    // ------------------------------------------------------------ settlement
    function testSettlePaysWholePotOnce() public {
        uint256 a = _buy(alice, 1, 0);
        uint256 b = _buy(bob, 1, 0);
        _buy(bob, 2, 1);
        _submit(a, 10);
        _submit(b, 20);
        VM.expectRevert(RunArcade.WeekOpen.selector);
        arcade.settle();
        _toEnd(EPOCH);
        uint256 b0 = token.balanceOf(bob);
        VM.prank(address(0xCAFE)); // permissionless
        arcade.settle();
        require(token.balanceOf(bob) - b0 == 3.5e18, "pot");
        require(token.balanceOf(address(arcade)) == 0 && arcade.liabilities() == 0);
        require(arcade.weekOf(EPOCH).settled && arcade.nextUnsettledEpoch() == EPOCH + 1);
        VM.expectRevert(RunArcade.WeekOpen.selector);
        arcade.settle();
    }

    function testMultiweekRolloverNoLoss() public {
        _buy(alice, 3, 21); // 5 IMD to pot, no score
        VM.warp(arcade.epochStart(EPOCH + 1) + 10);
        _buy(bob, 2, 2); // 2.5 IMD, no score
        VM.warp(arcade.epochStart(EPOCH + 3) + 10); // weeks +2 skipped entirely
        uint256 id = _buy(alice, 1, 0); // 0.5 IMD
        _submit(id, 77);
        VM.warp(arcade.epochEnd(EPOCH + 3) + 5 * weeksSec());
        uint256 total = token.balanceOf(address(arcade));
        require(total == 8e18 && arcade.liabilities() == total);
        for (uint256 i; i < 3; i++) {
            arcade.settle();
            _conserved();
        }
        require(arcade.weekOf(EPOCH + 3).pot == total);
        uint256 a0 = token.balanceOf(alice);
        require(arcade.settle() == EPOCH + 3);
        require(token.balanceOf(alice) - a0 == total);
        require(token.balanceOf(address(arcade)) == 0 && arcade.liabilities() == 0);
        // catch-up for remaining empty weeks is O(1) each and moves 0
        arcade.settle();
        require(arcade.nextUnsettledEpoch() == EPOCH + 5);
    }

    function weeksSec() internal pure returns (uint256) {
        return 604_800;
    }

    function testDonationAccounting() public {
        _buy(alice, 1, 0);
        VM.prank(bob);
        token.transfer(address(arcade), 3 * E);
        require(arcade.liabilities() == E / 2);
        _conserved();
        require(arcade.absorbDonations() == 3 * E);
        require(arcade.absorbDonations() == 0);
        require(arcade.weekOf(EPOCH).pot == 3.5e18 && arcade.liabilities() == 3.5e18);
        uint256 id = _buy(bob, 1, 0);
        _submit(id, 1);
        _toEnd(EPOCH);
        uint256 b0 = token.balanceOf(bob);
        arcade.settle();
        require(token.balanceOf(bob) - b0 == 4e18 && token.balanceOf(address(arcade)) == 0);
    }

    /// CR-05: a false-returning payout is deferred to unpaid(winner); settlement still advances.
    function testSettleFailedPayoutDefers() public {
        uint256 id = _buy(alice, 1, 0);
        _submit(id, 1);
        _toEnd(EPOCH);
        token.setMode(MockIMD.Mode.FalsePayment);
        arcade.settle();
        require(arcade.weekOf(EPOCH).settled && arcade.nextUnsettledEpoch() == EPOCH + 1, "advanced");
        require(arcade.unpaid(alice) == E / 2 && arcade.liabilities() == E / 2, "deferred");
        token.setMode(MockIMD.Mode.Honest);
        arcade.claim(alice);
        require(arcade.unpaid(alice) == 0 && arcade.liabilities() == 0, "claimed");
    }

    /// CR-05: settlement never stalls on token side effects; an exact payout is final even if the token
    /// mints elsewhere (the real IMD has no such hook). Purchases still reject supply changes.
    function testSettlementSupplyChangeDoesNotStall() public {
        uint256 id = _buy(alice, 1, 0);
        _submit(id, 1);
        _toEnd(EPOCH);
        token.setMode(MockIMD.Mode.MintOnSettlementPayment);
        arcade.settle();
        require(arcade.weekOf(EPOCH).settled && arcade.nextUnsettledEpoch() == EPOCH + 1, "advanced");
        require(token.balanceOf(address(arcade)) >= arcade.liabilities(), "backed");
    }

    function testFuzzConservation(uint8 n, uint256 seed) public {
        uint256 paid;
        for (uint256 i; i < uint256(n) % 12; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            address w = r & 1 == 0 ? alice : bob;
            if (r % 3 == 0) {
                uint256 id = _buy(w, 1, 0);
                paid += E;
                _submit(id, r % 1000);
            } else if (r % 3 == 1 && !arcade.royalActive(w)) {
                _buy(w, 3, 21);
                paid += 10 * E;
            } else if (!arcade.ownsSkin(w, 1 + r % 20)) {
                _buy(w, 2, 1 + r % 20);
                paid += 5 * E;
            }
            _conserved();
        }
        require(token.balanceOf(address(arcade)) == paid / 2 && arcade.liabilities() == paid / 2);
        require(token.balanceOf(DEV) == paid / 4 && token.balanceOf(SINK) == paid / 4);
        require(token.totalSupply() == 2000 * E);
        _toEnd(EPOCH);
        arcade.settle();
        uint256 rest = token.balanceOf(address(arcade));
        require(rest == arcade.liabilities());
    }

    // ------------------------------------------------------------ utils
    function _copy(RunVerifier.Admission memory a) internal pure returns (RunVerifier.Admission memory) {
        return RunVerifier.Admission(
            a.wallet,
            a.action,
            a.sku,
            a.epoch,
            a.nonce,
            a.expiry,
            a.rulesHash,
            a.termsHash,
            a.policyHash,
            a.seedCommitment
        );
    }

    function _copyS(RunVerifier.Score memory s) internal pure returns (RunVerifier.Score memory) {
        return RunVerifier.Score(
            s.wallet,
            s.sessionId,
            s.epoch,
            s.distanceMeters,
            s.royal,
            s.seedCommitment,
            s.rulesHash,
            s.replayHash,
            s.expiry
        );
    }

    function _malleate(bytes memory sig) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        uint256 n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
        return abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
    }
}
