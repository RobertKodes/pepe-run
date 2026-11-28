// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Optional, append-only input evidence journal for an existing RunArcade entry.
/// @dev This is a separate deployment. Neither production contract calls it; score/seed services
///      must require its seal before disclosure or signing if this journal is adopted.
interface ILiveInputLedger {
    struct Entry {
        address wallet;
        uint64 epoch;
        bool royal;
        bool scored;
        uint64 entryBlock;
        uint256 skin;
        bytes32 seedCommitment;
        bytes32 rulesHash;
    }

    function entryOf(uint256 entryId) external view returns (Entry memory);
}

interface ILiveInput1271 {
    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4);
}

contract LiveInputs {
    uint32 public constant MAX_RUN_TICKS = 432_000; // physics/2
    uint16 public constant MAX_WINDOW_TICKS = 3_600; // 60 seconds at 60 Hz
    uint16 public constant MAX_WINDOWS = 1_024;
    uint256 public constant LATE_SECONDS = 30;
    uint256 public constant EARLY_SECONDS = 2;
    bytes32 public constant RULES_HASH = 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338;
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant WINDOW_TYPEHASH = keccak256(
        "Window(uint256 entryId,uint32 number,uint32 fromTick,uint16 ticks,bytes32 masksHash,bytes32 previousPrefix,uint64 deadline)"
    );
    bytes32 public constant SEAL_TYPEHASH =
        keccak256("Seal(uint256 entryId,uint32 finalTick,bytes32 previousPrefix,uint64 deadline)");
    bytes32 public constant INIT_TAG = keccak256("PEPE_RUN_LIVE_INIT_V1");
    bytes32 public constant LINK_TAG = keccak256("PEPE_RUN_LIVE_LINK_V1");
    bytes32 public constant SEAL_TAG = keccak256("PEPE_RUN_LIVE_SEAL_V1");
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    ILiveInputLedger public immutable ledger;
    bytes32 private immutable cachedDomain;
    uint256 private immutable deployedChainId;

    struct Journal {
        address wallet;
        uint64 startTime;
        uint32 nextTick;
        uint16 windows;
        bytes32 prefix;
        bytes32 terminalPrefix;
    }

    struct WindowInput {
        uint16 number;
        uint32 fromTick;
        uint16 ticks;
        bytes packedMasks;
        uint64 deadline;
    }

    mapping(uint256 => Journal) public journals;

    event Begun(
        uint256 indexed entryId,
        address indexed wallet,
        uint64 startTime,
        uint256 startBlock,
        bytes32 seedCommitment,
        bytes32 rulesHash,
        bytes32 prefix
    );
    /// @dev Packed masks are the evidence: four 2-bit masks per byte, low bits first.
    event WindowCommitted(
        uint256 indexed entryId,
        uint16 indexed number,
        uint32 fromTick,
        uint16 ticks,
        bytes packedMasks,
        bytes32 previousPrefix,
        bytes32 prefix,
        uint64 observedAt,
        uint256 observedBlock
    );
    event Sealed(
        uint256 indexed entryId,
        uint32 finalTick,
        bytes32 previousPrefix,
        bytes32 terminalPrefix,
        uint64 observedAt,
        uint256 observedBlock
    );

    error InvalidLedger();
    error InvalidEntry();
    error NotWallet();
    error AlreadyBegun();
    error NotBegun();
    error AlreadySealed();
    error WindowOrder();
    error WindowBounds();
    error InvalidMasks();
    error WindowTiming();
    error Expired();
    error InvalidSignature();

    constructor(ILiveInputLedger ledger_) {
        if (address(ledger_).code.length == 0) revert InvalidLedger();
        ledger = ledger_;
        deployedChainId = block.chainid;
        cachedDomain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("PEPE RUN LiveInputs"), keccak256("1"), block.chainid, address(this))
        );
    }

    function domainSeparator() external view returns (bytes32) {
        return _domain();
    }

    function isSealed(uint256 entryId) external view returns (bool) {
        return journals[entryId].terminalPrefix != bytes32(0);
    }

    function _domain() private view returns (bytes32) {
        if (block.chainid == deployedChainId) return cachedDomain;
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("PEPE RUN LiveInputs"), keccak256("1"), block.chainid, address(this))
        );
    }

    /// @notice Wallet starts the clock; a relayer can submit subsequent signed windows and seal.
    function begin(uint256 entryId) external {
        Journal storage j = journals[entryId];
        if (j.wallet != address(0)) revert AlreadyBegun();
        ILiveInputLedger.Entry memory e = ledger.entryOf(entryId);
        if (e.wallet == address(0) || e.scored || e.rulesHash != RULES_HASH || e.seedCommitment == bytes32(0)) {
            revert InvalidEntry();
        }
        if (msg.sender != e.wallet) revert NotWallet();
        uint64 observed = uint64(block.timestamp);
        bytes32 prefix = keccak256(
            abi.encode(
                INIT_TAG,
                _domain(),
                address(ledger),
                entryId,
                e.wallet,
                e.seedCommitment,
                e.rulesHash,
                observed,
                block.number
            )
        );
        j.wallet = e.wallet;
        j.startTime = observed;
        j.prefix = prefix;
        emit Begun(entryId, e.wallet, observed, block.number, e.seedCommitment, e.rulesHash, prefix);
    }

    function windowDigest(
        uint256 entryId,
        uint32 number,
        uint32 fromTick,
        uint16 ticks,
        bytes32 masksHash,
        bytes32 previousPrefix,
        uint64 deadline
    ) public view returns (bytes32) {
        bytes32 sh = keccak256(
            abi.encode(WINDOW_TYPEHASH, entryId, number, fromTick, ticks, masksHash, previousPrefix, deadline)
        );
        return keccak256(abi.encodePacked(hex"1901", _domain(), sh));
    }

    function sealDigest(uint256 entryId, uint32 finalTick, bytes32 previousPrefix, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 sh = keccak256(abi.encode(SEAL_TYPEHASH, entryId, finalTick, previousPrefix, deadline));
        return keccak256(abi.encodePacked(hex"1901", _domain(), sh));
    }

    /// @notice The wallet signs the next numbered window. Anyone may pay to relay it.
    function append(uint256 entryId, WindowInput calldata input, bytes calldata signature) external {
        Journal storage j = journals[entryId];
        if (j.wallet == address(0)) revert NotBegun();
        if (j.terminalPrefix != bytes32(0)) revert AlreadySealed();
        if (input.number != j.windows || input.fromTick != j.nextTick) revert WindowOrder();
        if (
            input.number >= MAX_WINDOWS || input.ticks == 0 || input.ticks > MAX_WINDOW_TICKS
                || uint256(input.fromTick) + input.ticks > MAX_RUN_TICKS
        ) revert WindowBounds();
        if (input.packedMasks.length != (uint256(input.ticks) + 3) / 4) revert InvalidMasks();
        uint256 unused = (4 - (uint256(input.ticks) % 4)) % 4;
        if (unused != 0 && (uint8(input.packedMasks[input.packedMasks.length - 1]) >> (8 - 2 * unused)) != 0) {
            revert InvalidMasks();
        }
        if (input.fromTick == 0 && (uint8(input.packedMasks[0]) & 3) != 0) revert InvalidMasks();
        _timely(j.startTime, uint256(input.fromTick) + input.ticks, false);
        if (block.timestamp > input.deadline) revert Expired();
        bytes32 old = j.prefix;
        bytes32 masksHash = keccak256(input.packedMasks);
        _authorize(
            j.wallet,
            windowDigest(entryId, input.number, input.fromTick, input.ticks, masksHash, old, input.deadline),
            signature
        );
        uint64 observed = uint64(block.timestamp);
        bytes32 next = keccak256(
            abi.encode(
                LINK_TAG,
                _domain(),
                entryId,
                input.number,
                input.fromTick,
                input.ticks,
                masksHash,
                old,
                observed,
                block.number
            )
        );
        j.prefix = next;
        j.nextTick = input.fromTick + input.ticks;
        j.windows = input.number + 1;
        emit WindowCommitted(
            entryId, input.number, input.fromTick, input.ticks, input.packedMasks, old, next, observed, block.number
        );
    }

    /// @notice The final tick must be exactly the committed end. The seal is unique and irreversible.
    function seal(uint256 entryId, uint32 finalTick, uint64 deadline, bytes calldata signature) external {
        Journal storage j = journals[entryId];
        if (j.wallet == address(0)) revert NotBegun();
        if (j.terminalPrefix != bytes32(0)) revert AlreadySealed();
        if (j.windows == 0 || finalTick != j.nextTick) revert WindowOrder();
        _timely(j.startTime, finalTick, true);
        if (block.timestamp > deadline) revert Expired();
        bytes32 old = j.prefix;
        _authorize(j.wallet, sealDigest(entryId, finalTick, old, deadline), signature);
        uint64 observed = uint64(block.timestamp);
        bytes32 terminal = keccak256(abi.encode(SEAL_TAG, _domain(), entryId, finalTick, old, observed, block.number));
        j.terminalPrefix = terminal;
        emit Sealed(entryId, finalTick, old, terminal, observed, block.number);
    }

    function _timely(uint64 startTime, uint256 endTick, bool terminal) private view {
        // endTick is in 60 Hz ticks: ceil(endTick / 60) seconds.
        uint256 endTime = uint256(startTime) + (endTick + 59) / 60;
        if (terminal) {
            if (block.timestamp < endTime || block.timestamp > endTime + LATE_SECONDS) revert WindowTiming();
        } else if (block.timestamp + EARLY_SECONDS < endTime || block.timestamp > endTime + LATE_SECONDS) {
            revert WindowTiming();
        }
    }

    function _authorize(address wallet, bytes32 digest, bytes calldata signature) private view {
        if (wallet.code.length != 0) {
            (bool ok, bytes memory answer) =
                wallet.staticcall(abi.encodeCall(ILiveInput1271.isValidSignature, (digest, signature)));
            if (!ok || answer.length < 32 || abi.decode(answer, (bytes4)) != 0x1626ba7e) revert InvalidSignature();
            return;
        }
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (r == 0 || s == 0 || uint256(s) > HALF_ORDER || (v != 27 && v != 28) || ecrecover(digest, v, r, s) != wallet)
        {
            revert InvalidSignature();
        }
    }
}
