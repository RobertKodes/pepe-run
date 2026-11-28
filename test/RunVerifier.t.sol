// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "../src/RunVerifier.sol";

interface Vm {
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function chainId(uint256 newChainId) external;
    function warp(uint256 newTimestamp) external;
    function prank(address sender) external;
    function expectRevert(bytes4 selector) external;
}

contract RunVerifierTest {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant LEDGER = 0x1111111111111111111111111111111111111111;
    address private constant WALLET = 0x2222222222222222222222222222222222222222;
    address private constant OTHER_LEDGER = 0x3333333333333333333333333333333333333333;
    uint256 private constant AUTHORITY_KEY = 1;
    uint256 private constant REPLAY_KEY = 2;
    uint256 private constant EXPIRY = 2_000_000_000;
    uint256 private constant CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;

    RunVerifier private verifier;
    address private authority;
    address private replayVerifier;

    function setUp() public {
        verifier = new RunVerifier();
        authority = VM.addr(AUTHORITY_KEY);
        replayVerifier = VM.addr(REPLAY_KEY);
        VM.chainId(1);
        VM.warp(EXPIRY - 1);
    }

    // BEGIN GENERATED V3 VECTORS
    function testCurrentRulesVectors() public {
        VM.prank(LEDGER);
        require(verifier.domainSeparator() == 0x3035e66d83b8ecab89e87536f7c816f618d9e9d05647f755918b51666cf9a3cf);
        require(_admissionDigest(_admission()) == 0x57f006d2c0342e634e090b4ba3816f93b189aff405d558d1f2bcc25f8540ea19);
        require(_scoreDigest(_score()) == 0x6e2ac09d027fce3956c1416f05de9a9128eb5039e3fc406487c1ad6e39d814c8);
        require(verifier.RULES_HASH() == 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338);
        require(verifier.SEED_DERIVATION_VERSION() == 2);
        require(keccak256(bytes(verifier.RULES_VERSION())) == keccak256(bytes("peperun-physics/2")));
        bytes32 secret = 0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e;
        bytes32 blockHash = 0xabababababababababababababababababababababababababababababababab;
        VM.prank(LEDGER);
        require(
            verifier.deriveSeed(3, secret, blockHash)
                == 0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b
        );
        require(
            verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 0)
                == 0xb6a415fd694e3461103ed5be9887f0223a54348782dcebe78822c24f1205e63b
        );
        require(
            uint32(bytes4(verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 0)))
                == 3064206845
        );
        require(
            verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 1)
                == 0x35115654c3ca4bbf0cf1758276d36ec2c41f959fe114ccd4c943950c1e21b1da
        );
        require(
            uint32(bytes4(verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 1)))
                == 890328660
        );
        require(
            verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 2)
                == 0xadb02b9d1c9f22ef8d582205576d99a5fceed0e6948b1ff1c13dff424b623dcc
        );
        require(
            uint32(bytes4(verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 2)))
                == 2914003869
        );
        require(
            verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 3)
                == 0x2c79be928a83c6995a8a0104597d2d94d0a7f526b731e65b49fb62f91412fe57
        );
        require(
            uint32(bytes4(verifier.courseBlock(0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 3)))
                == 746176146
        );
        require(
            verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 0)
                == 0xc958605ac9703027237caf51b96164eac10762bd4332a17bf72e096852020d90
        );
        require(
            uint32(bytes4(verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 0)))
                == 3378012250
        );
        require(
            verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 1)
                == 0xb1ae4fb2c38072755c8d1929b2b243b774a2a65c4e61c46fe72e195ed242ef7a
        );
        require(
            uint32(bytes4(verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 1)))
                == 2980990898
        );
        require(
            verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 2)
                == 0xedfa4c5f16759f5ca46308ea2c90d1fdbc8f68e43cb131c9ede04466606ee466
        );
        require(
            uint32(bytes4(verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 2)))
                == 3992603743
        );
        require(
            verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 3)
                == 0x7a7404b6367769d770c8e11a355838eda77ecb8190bc84ed21eac51c4356b17f
        );
        require(
            uint32(bytes4(verifier.courseBlock(0xfd623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b, 3)))
                == 2054423734
        );
    }
    // END GENERATED V3 VECTORS

    function testLegacyV2DigestsAndSignaturesRejected() public {
        bytes32 oldDomain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("RunVerifier"),
                keccak256("2"),
                uint256(1),
                LEDGER
            )
        );
        require(oldDomain == 0xac058b1c39d060b4471b3dde9f267d532462c6cddb5a1f4767440eb119f65a3b);
        bytes32 oldAdmission = keccak256(
            abi.encodePacked(hex"1901", oldDomain, keccak256(abi.encode(verifier.ADMISSION_TYPEHASH(), _admission())))
        );
        bytes32 oldScore = keccak256(
            abi.encodePacked(hex"1901", oldDomain, keccak256(abi.encode(verifier.SCORE_TYPEHASH(), _score())))
        );
        require(oldAdmission == 0x915ddd7dff55aa5e7af645647f87b134981537a4080b1e0c138c9334d68cf842);
        require(oldScore == 0x0a15720ce9dbb39bd9889f99e6759fc8a2cc0f5937a092f9d6e6d19b545f8b75);
        _rejectAdmission(_admission(), _sign(AUTHORITY_KEY, oldAdmission));
        _rejectScore(_score(), _sign(AUTHORITY_KEY, oldScore), _sign(REPLAY_KEY, oldScore));
    }

    function testSeedVectors() public {
        bytes32 secret = 0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e;
        bytes32 blockHash = 0xabababababababababababababababababababababababababababababababab;
        VM.prank(LEDGER);
        require(
            verifier.seedCommitment(WALLET, 9, secret)
                == 0x034316df8448b42d0c37a9e1f545e4cd42a091b12fda4dfb529e562e2c8d07a3
        );
        VM.prank(LEDGER);
        require(verifier.deriveSeedLegacyV1(3, secret, blockHash) == 3417026948);
        VM.prank(OTHER_LEDGER);
        require(verifier.deriveSeedLegacyV1(3, secret, blockHash) != 3417026948);
        VM.prank(LEDGER);
        bytes32 current = verifier.deriveSeed(3, secret, blockHash);
        VM.prank(OTHER_LEDGER);
        require(verifier.deriveSeed(3, secret, blockHash) != current);
        VM.chainId(11155111);
        VM.prank(LEDGER);
        require(verifier.deriveSeed(3, secret, blockHash) != current);
    }

    function testScoreSessionIdIsEntryId() public pure {
        require(_score().sessionId == bytes32(uint256(3)));
    }

    function testExpiryBoundary() public {
        RunVerifier.Admission memory admission = _admission();
        RunVerifier.Score memory score = _score();
        bytes memory admissionSig = _sign(AUTHORITY_KEY, _admissionDigest(admission));
        (bytes memory authoritySig, bytes memory replaySig) = _scoreSignatures(score);

        VM.warp(EXPIRY);
        VM.prank(LEDGER);
        require(verifier.verifyAdmission(admission, authority, admissionSig));
        VM.prank(LEDGER);
        require(verifier.verifyScore(score, authority, replayVerifier, authoritySig, replaySig));

        VM.warp(EXPIRY + 1);
        VM.expectRevert(RunVerifier.Expired.selector);
        VM.prank(LEDGER);
        verifier.verifyAdmission(admission, authority, admissionSig);
        VM.expectRevert(RunVerifier.Expired.selector);
        VM.prank(LEDGER);
        verifier.verifyScore(score, authority, replayVerifier, authoritySig, replaySig);
    }

    function testWrongLedgerAndChain() public {
        RunVerifier.Admission memory admission = _admission();
        RunVerifier.Score memory score = _score();
        bytes memory admissionSig = _sign(AUTHORITY_KEY, _admissionDigest(admission));
        (bytes memory authoritySig, bytes memory replaySig) = _scoreSignatures(score);

        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        VM.prank(OTHER_LEDGER);
        verifier.verifyAdmission(admission, authority, admissionSig);
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        VM.prank(OTHER_LEDGER);
        verifier.verifyScore(score, authority, replayVerifier, authoritySig, replaySig);

        VM.chainId(8453);
        _rejectAdmission(admission, admissionSig);
        _rejectScore(score, authoritySig, replaySig);
    }

    function testInvalidRoles() public {
        VM.expectRevert(RunVerifier.InvalidRoles.selector);
        verifier.verifyAdmission(_admission(), address(0), "");
        VM.expectRevert(RunVerifier.InvalidRoles.selector);
        verifier.verifyScore(_score(), address(0), replayVerifier, "", "");
        VM.expectRevert(RunVerifier.InvalidRoles.selector);
        verifier.verifyScore(_score(), authority, address(0), "", "");
        VM.expectRevert(RunVerifier.InvalidRoles.selector);
        verifier.verifyScore(_score(), authority, authority, "", "");
    }

    function testSwappedDuplicatedAndCrossTypeSignatures() public {
        RunVerifier.Admission memory admission = _admission();
        RunVerifier.Score memory score = _score();
        bytes memory admissionSig = _sign(AUTHORITY_KEY, _admissionDigest(admission));
        (bytes memory authoritySig, bytes memory replaySig) = _scoreSignatures(score);

        _rejectScore(score, replaySig, authoritySig);
        _rejectScore(score, authoritySig, authoritySig);
        _rejectScore(score, admissionSig, replaySig);
        _rejectAdmission(admission, authoritySig);
        _rejectAdmission(admission, _sign(REPLAY_KEY, _admissionDigest(admission)));
    }

    function testNoncanonicalSignatures() public {
        RunVerifier.Admission memory admission = _admission();
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(AUTHORITY_KEY, _admissionDigest(admission));
        uint8 flippedV = v == 27 ? 28 : 27;
        bytes32 highS = bytes32(CURVE_ORDER - uint256(s));

        _rejectAdmission(admission, abi.encodePacked(r, highS, flippedV));
        _rejectAdmission(admission, abi.encodePacked(r, s, uint8(v - 27)));
        _rejectAdmission(admission, abi.encodePacked(r, s));
        _rejectAdmission(admission, abi.encodePacked(r, s, v, uint8(0)));
        _rejectAdmission(admission, abi.encodePacked(bytes32(0), s, v));
        _rejectAdmission(admission, abi.encodePacked(r, bytes32(0), v));
        _rejectAdmission(admission, abi.encodePacked(bytes32(type(uint256).max), s, v));

        RunVerifier.Score memory score = _score();
        (bytes memory authoritySig,) = _scoreSignatures(score);
        (v, r, s) = VM.sign(REPLAY_KEY, _scoreDigest(score));
        flippedV = v == 27 ? 28 : 27;
        highS = bytes32(CURVE_ORDER - uint256(s));
        _rejectScore(score, authoritySig, abi.encodePacked(r, highS, flippedV));
    }

    function testAdmissionBindsEveryField() public {
        RunVerifier.Admission memory admission = _admission();
        bytes memory signature = _sign(AUTHORITY_KEY, _admissionDigest(admission));
        admission.wallet = OTHER_LEDGER;
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.action++;
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.sku++;
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.epoch++;
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.nonce++;
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.expiry++;
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.rulesHash = bytes32(0);
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.termsHash = bytes32(0);
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.policyHash = bytes32(0);
        _rejectAdmission(admission, signature);
        admission = _admission();
        admission.seedCommitment = bytes32(0);
        _rejectAdmission(admission, signature);
    }

    function testScoreBindsEveryField() public {
        RunVerifier.Score memory score = _score();
        (bytes memory authoritySig, bytes memory replaySig) = _scoreSignatures(score);
        score.wallet = OTHER_LEDGER;
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.sessionId = bytes32(0);
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.epoch++;
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.distanceMeters++;
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.royal = false;
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.seedCommitment = bytes32(0);
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.rulesHash = bytes32(0);
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.replayHash = bytes32(0);
        _rejectScore(score, authoritySig, replaySig);
        score = _score();
        score.expiry++;
        _rejectScore(score, authoritySig, replaySig);
    }

    function testFuzzAdmission(RunVerifier.Admission memory admission) public {
        VM.warp(admission.expiry);
        bytes memory signature = _sign(AUTHORITY_KEY, _admissionDigest(admission));
        VM.prank(LEDGER);
        require(verifier.verifyAdmission(admission, authority, signature));
        admission.nonce ^= 1;
        _rejectAdmission(admission, signature);
    }

    function testFuzzScore(RunVerifier.Score memory score) public {
        VM.warp(score.expiry);
        (bytes memory authoritySig, bytes memory replaySig) = _scoreSignatures(score);
        VM.prank(LEDGER);
        require(verifier.verifyScore(score, authority, replayVerifier, authoritySig, replaySig));
        score.distanceMeters ^= 1;
        bytes memory updatedAuthoritySig = _sign(AUTHORITY_KEY, _scoreDigest(score));
        _rejectScore(score, updatedAuthoritySig, replaySig);
    }

    function _admission() private pure returns (RunVerifier.Admission memory) {
        return RunVerifier.Admission(
            WALLET,
            1,
            5,
            42,
            9,
            EXPIRY,
            bytes32(uint256(5)),
            bytes32(uint256(7)),
            bytes32(uint256(8)),
            bytes32(uint256(4))
        );
    }

    function _score() private pure returns (RunVerifier.Score memory) {
        return RunVerifier.Score(
            WALLET,
            bytes32(uint256(3)),
            42,
            1234,
            true,
            bytes32(uint256(4)),
            bytes32(uint256(5)),
            bytes32(uint256(6)),
            EXPIRY
        );
    }

    function _admissionDigest(RunVerifier.Admission memory admission) private returns (bytes32) {
        VM.prank(LEDGER);
        return verifier.admissionDigest(admission);
    }

    function _scoreDigest(RunVerifier.Score memory score) private returns (bytes32) {
        VM.prank(LEDGER);
        return verifier.scoreDigest(score);
    }

    function _sign(uint256 key, bytes32 digest) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _scoreSignatures(RunVerifier.Score memory score) private returns (bytes memory, bytes memory) {
        bytes32 digest = _scoreDigest(score);
        return (_sign(AUTHORITY_KEY, digest), _sign(REPLAY_KEY, digest));
    }

    function _rejectAdmission(RunVerifier.Admission memory admission, bytes memory signature) private {
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        VM.prank(LEDGER);
        verifier.verifyAdmission(admission, authority, signature);
    }

    function _rejectScore(RunVerifier.Score memory score, bytes memory authoritySig, bytes memory replaySig) private {
        VM.expectRevert(RunVerifier.InvalidSignature.selector);
        VM.prank(LEDGER);
        verifier.verifyScore(score, authority, replayVerifier, authoritySig, replaySig);
    }
}
