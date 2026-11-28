// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Stateless EIP-712 verification for the calling ledger.
/// @dev The ledger authenticates role configuration, enforces game policy and consumes authorizations.
contract RunVerifier {
    struct Admission {
        address wallet;
        uint8 action;
        uint256 sku;
        uint256 epoch;
        uint256 nonce;
        uint256 expiry;
        bytes32 rulesHash;
        bytes32 termsHash;
        bytes32 policyHash;
        bytes32 seedCommitment;
    }

    /// @dev sessionId MUST equal bytes32(entryId) of the ledger entry; the ledger enforces it.
    struct Score {
        address wallet;
        bytes32 sessionId;
        uint256 epoch;
        uint256 distanceMeters;
        bool royal;
        bytes32 seedCommitment;
        bytes32 rulesHash;
        bytes32 replayHash;
        uint256 expiry;
    }

    bytes32 public constant ADMISSION_TYPEHASH = keccak256(
        "Admission(address wallet,uint8 action,uint256 sku,uint256 epoch,uint256 nonce,uint256 expiry,bytes32 rulesHash,bytes32 termsHash,bytes32 policyHash,bytes32 seedCommitment)"
    );
    bytes32 public constant SCORE_TYPEHASH = keccak256(
        "Score(address wallet,bytes32 sessionId,uint256 epoch,uint256 distanceMeters,bool royal,bytes32 seedCommitment,bytes32 rulesHash,bytes32 replayHash,uint256 expiry)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("RunVerifier");
    bytes32 private constant VERSION_HASH = keccak256("3");
    string public constant RULES_VERSION = "peperun-physics/2";
    bytes32 public constant RULES_HASH = 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338;
    uint256 public constant SEED_DERIVATION_VERSION = 2;
    bytes32 public constant SEED_COMMIT_TAG = keccak256("PEPE_RUN_SEED_COMMIT_V1");
    bytes32 public constant SEED_DERIVE_TAG = keccak256("PEPE_RUN_SEED_DERIVE_V2");
    bytes32 public constant COURSE_PRF_TAG = keccak256("PEPE_RUN_COURSE_PRF_V2");
    uint256 private constant HALF_CURVE_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    error InvalidRoles();
    error Expired();
    error InvalidSignature();

    /// @notice The EIP-712 domain separator for the current chain and msg.sender.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, msg.sender));
    }

    function admissionDigest(Admission calldata admission) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(ADMISSION_TYPEHASH, admission)));
    }

    function scoreDigest(Score calldata score) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(SCORE_TYPEHASH, score)));
    }

    /// @notice Reverts unless the authority signed a current admission for this ledger.
    function verifyAdmission(Admission calldata admission, address authority, bytes calldata signature)
        external
        view
        returns (bool)
    {
        if (authority == address(0)) revert InvalidRoles();
        if (block.timestamp > admission.expiry) revert Expired();
        _requireSignature(admissionDigest(admission), authority, signature);
        return true;
    }

    /// @notice Reverts unless both distinct roles signed the same current score for this ledger.
    function verifyScore(
        Score calldata score,
        address authority,
        address replayVerifier,
        bytes calldata authoritySignature,
        bytes calldata replaySignature
    ) external view returns (bool) {
        if (authority == address(0) || replayVerifier == address(0) || authority == replayVerifier) {
            revert InvalidRoles();
        }
        if (block.timestamp > score.expiry) revert Expired();

        bytes32 digest = scoreDigest(score);
        _requireSignature(digest, authority, authoritySignature);
        _requireSignature(digest, replayVerifier, replaySignature);
        return true;
    }

    /// @notice Commitment to a server seed secret, published in the Admission before payment.
    function seedCommitment(address wallet, uint256 nonce, bytes32 seedSecret) external view returns (bytes32) {
        return keccak256(abi.encode(SEED_COMMIT_TAG, block.chainid, msg.sender, wallet, nonce, seedSecret));
    }

    /// @notice Rules v2 engine seed: ALL 256 bits of the tagged mix. Never cast this to uint32.
    /// @dev The caller must independently enforce commitment opening, entryBlock+2 and finalized canonical-chain evidence.
    function deriveSeed(uint256 entryId, bytes32 seedSecret, bytes32 seedBlockHash) external view returns (bytes32) {
        return keccak256(abi.encode(SEED_DERIVE_TAG, block.chainid, msg.sender, entryId, seedSecret, seedBlockHash));
    }

    /// @notice Archive-only v1 derivation, explicitly named; v3 signatures never use this course.
    function deriveSeedLegacyV1(uint256 entryId, bytes32 seedSecret, bytes32 seedBlockHash)
        external
        view
        returns (uint32)
    {
        return uint32(
            uint256(
                keccak256(
                    abi.encode(
                        keccak256("PEPE_RUN_SEED_DERIVE_V1"),
                        block.chainid,
                        msg.sender,
                        entryId,
                        seedSecret,
                        seedBlockHash
                    )
                )
            )
        );
    }

    /// @notice Synchronous keyed course PRF, for cross-language verification. The seed is private during play.
    /// @dev Engine draw = uint32(bytes4(courseBlock(seed,counter))); two draws per obstacle, counters start at zero.
    function courseBlock(bytes32 seed, uint256 counter) external pure returns (bytes32) {
        return keccak256(abi.encode(COURSE_PRF_TAG, seed, counter));
    }

    function _digest(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(), structHash));
    }

    function _requireSignature(bytes32 digest, address expectedSigner, bytes calldata signature) private pure {
        if (signature.length != 65) revert InvalidSignature();

        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (r == bytes32(0) || s == bytes32(0) || uint256(s) > HALF_CURVE_ORDER || (v != 27 && v != 28)) {
            revert InvalidSignature();
        }

        if (ecrecover(digest, v, r, s) != expectedSigner) revert InvalidSignature();
    }
}
