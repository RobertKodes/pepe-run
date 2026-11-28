// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {LiveInputs, ILiveInputLedger} from "../../src/replay/LiveInputs.sol";

interface VmLive {
    function addr(uint256 key) external returns (address);
    function sign(uint256 key, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function chainId(uint256 id) external;
    function warp(uint256 time) external;
    function prank(address sender) external;
    function expectRevert(bytes4 selector) external;
}

contract EntryFixture is ILiveInputLedger {
    mapping(uint256 => Entry) internal entries;

    function setEntry(uint256 id, address wallet, bytes32 seed, bytes32 rules) external {
        entries[id] = Entry(wallet, 1, false, false, 1, 0, seed, rules);
    }

    function entryOf(uint256 id) external view returns (Entry memory) {
        return entries[id];
    }

    function markScored(uint256 id) external {
        entries[id].scored = true;
    }
}

contract LiveInputsTest {
    VmLive private constant VM = VmLive(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant KEY = 771;
    uint256 private constant ENTRY = 7;
    uint256 private constant START = 1_700_000_000;
    address private constant RELAYER_A = address(0xA1);
    address private constant RELAYER_B = address(0xB2);
    EntryFixture private ledger;
    LiveInputs private journal;
    address private wallet;

    function setUp() public {
        VM.chainId(1);
        VM.warp(START);
        wallet = VM.addr(KEY);
        ledger = new EntryFixture();
        ledger.setEntry(
            ENTRY, wallet, keccak256("sealed seed"), 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338
        );
        journal = new LiveInputs(ledger);
    }

    function _sign(bytes32 digest) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(KEY, digest);
        return abi.encodePacked(r, s, v);
    }

    function _begin() private {
        VM.prank(wallet);
        journal.begin(ENTRY);
    }

    function _packet(uint16 number, uint32 fromTick, uint16 ticks, bytes memory packed)
        private
        pure
        returns (LiveInputs.WindowInput memory)
    {
        return LiveInputs.WindowInput(number, fromTick, ticks, packed, uint64(START + 100));
    }

    function testFullSizeWindow() public {
        _begin();
        VM.warp(START + 60);
        _append(_packet(0, 0, 3600, new bytes(900)), RELAYER_A);
        _seal(3600, RELAYER_B);
        (,, uint32 tick, uint16 windows,, bytes32 terminal) = journal.journals(ENTRY);
        require(tick == 3600 && windows == 1 && terminal != bytes32(0), "full window");
    }

    function testFullSizeNonzeroMasks() public {
        _begin();
        bytes memory packed = new bytes(900);
        for (uint256 i; i < packed.length; i++) {
            packed[i] = 0xff;
        }
        packed[0] = 0xfc; // tick zero must be neutral
        VM.warp(START + 60);
        _append(_packet(0, 0, 3600, packed), RELAYER_A);
        _seal(3600, RELAYER_B);
    }

    function testTwoFullSizeWindows() public {
        _begin();
        bytes memory packed = new bytes(900);
        for (uint256 i; i < packed.length; i++) {
            packed[i] = 0xff;
        }
        packed[0] = 0xfc;
        VM.warp(START + 60);
        _append(_packet(0, 0, 3600, packed), RELAYER_A);
        packed[0] = 0xff;
        VM.warp(START + 120);
        LiveInputs.WindowInput memory second = _packet(1, 3600, 3600, packed);
        second.deadline = uint64(START + 200);
        _append(second, RELAYER_B);
        (,, uint32 tick, uint16 windows,,) = journal.journals(ENTRY);
        require(tick == 7200 && windows == 2, "second window");
    }

    function _append(LiveInputs.WindowInput memory p, address relayer) private {
        (,,,, bytes32 prefix,) = journal.journals(ENTRY);
        bytes32 d =
            journal.windowDigest(ENTRY, p.number, p.fromTick, p.ticks, keccak256(p.packedMasks), prefix, p.deadline);
        bytes memory sig = _sign(d);
        VM.prank(relayer);
        journal.append(ENTRY, p, sig);
    }

    function _seal(uint32 tick, address relayer) private {
        (,,,, bytes32 prefix,) = journal.journals(ENTRY);
        uint64 deadline = uint64(START + 100);
        bytes memory sig = _sign(journal.sealDigest(ENTRY, tick, prefix, deadline));
        VM.prank(relayer);
        journal.seal(ENTRY, tick, deadline, sig);
    }

    function _rejectAppend(LiveInputs.WindowInput memory p, bytes4 selector) private {
        (,,,, bytes32 prefix,) = journal.journals(ENTRY);
        bytes memory sig = _sign(
            journal.windowDigest(ENTRY, p.number, p.fromTick, p.ticks, keccak256(p.packedMasks), prefix, p.deadline)
        );
        VM.expectRevert(selector);
        journal.append(ENTRY, p, sig);
    }

    function _rejectSeal(uint32 tick, bytes4 selector) private {
        (,,,, bytes32 prefix,) = journal.journals(ENTRY);
        uint64 deadline = uint64(START + 100);
        bytes memory sig = _sign(journal.sealDigest(ENTRY, tick, prefix, deadline));
        VM.expectRevert(selector);
        journal.seal(ENTRY, tick, deadline, sig);
    }

    function testOrderedWindowsAndSeal() public {
        _begin();
        require(!journal.isSealed(ENTRY), "premature gate");
        VM.warp(START + 1);
        _append(_packet(0, 0, 4, hex"e4"), RELAYER_A);
        bytes32 first;
        (,,,, first,) = journal.journals(ENTRY);
        VM.warp(START + 2);
        _append(_packet(1, 4, 4, hex"1b"), RELAYER_B);
        bytes32 second;
        uint32 tick;
        uint16 windows;
        (,, tick, windows, second,) = journal.journals(ENTRY);
        require(first != second && tick == 8 && windows == 2, "chain did not advance");
        _seal(8, RELAYER_A);
        (,,,,, bytes32 terminal) = journal.journals(ENTRY);
        require(terminal != bytes32(0) && journal.isSealed(ENTRY), "unsealed");
        _rejectSeal(8, LiveInputs.AlreadySealed.selector);
        _rejectAppend(_packet(2, 8, 4, hex"00"), LiveInputs.AlreadySealed.selector);
    }

    function testDuplicateConflictingReorderedAndMissingWindows() public {
        _begin();
        VM.warp(START + 1);
        LiveInputs.WindowInput memory first = _packet(0, 0, 4, hex"e4");
        _append(first, RELAYER_A);
        _rejectAppend(first, LiveInputs.WindowOrder.selector);
        _rejectAppend(_packet(0, 0, 4, hex"00"), LiveInputs.WindowOrder.selector);
        _rejectAppend(_packet(2, 4, 4, hex"00"), LiveInputs.WindowOrder.selector);
        _rejectAppend(_packet(1, 8, 4, hex"00"), LiveInputs.WindowOrder.selector);
        _rejectSeal(8, LiveInputs.WindowOrder.selector);
    }

    function testInvalidSignaturesDomainsAndMasks() public {
        _begin();
        VM.warp(START + 1);
        LiveInputs.WindowInput memory p = _packet(0, 0, 4, hex"e4");
        bytes32 wrong = journal.windowDigest(ENTRY + 1, 0, 0, 4, keccak256(p.packedMasks), bytes32(0), p.deadline);
        bytes memory badSig = _sign(wrong);
        VM.expectRevert(LiveInputs.InvalidSignature.selector);
        journal.append(ENTRY, p, badSig);
        _rejectAppend(_packet(0, 0, 4, hex"e400"), LiveInputs.InvalidMasks.selector);
        _rejectAppend(_packet(0, 0, 1, hex"fc"), LiveInputs.InvalidMasks.selector);
        _rejectAppend(_packet(0, 0, 1, hex"01"), LiveInputs.InvalidMasks.selector);
        _rejectAppend(_packet(0, 0, 3601, new bytes(901)), LiveInputs.WindowBounds.selector);
    }

    function testChainAndJournalDomainsCannotBeReplayed() public {
        _begin();
        VM.warp(START + 1);
        LiveInputs.WindowInput memory p = _packet(0, 0, 4, hex"e4");
        (,,,, bytes32 prefix,) = journal.journals(ENTRY);
        bytes32 onOne = journal.windowDigest(ENTRY, 0, 0, 4, keccak256(p.packedMasks), prefix, p.deadline);
        LiveInputs other = new LiveInputs(ledger);
        bytes memory otherSig = _sign(other.windowDigest(ENTRY, 0, 0, 4, keccak256(p.packedMasks), prefix, p.deadline));
        VM.expectRevert(LiveInputs.InvalidSignature.selector);
        journal.append(ENTRY, p, otherSig);
        VM.chainId(11155111);
        require(
            onOne != journal.windowDigest(ENTRY, 0, 0, 4, keccak256(p.packedMasks), prefix, p.deadline),
            "domain unchanged"
        );
        bytes memory oldSig = _sign(onOne);
        VM.expectRevert(LiveInputs.InvalidSignature.selector);
        journal.append(ENTRY, p, oldSig);
        bytes memory currentSig =
            _sign(journal.windowDigest(ENTRY, 0, 0, 4, keccak256(p.packedMasks), prefix, p.deadline));
        journal.append(ENTRY, p, currentSig);
    }

    function testTimingPrematureSealAndLateWindow() public {
        _begin();
        LiveInputs.WindowInput memory longWindow = _packet(0, 0, 600, new bytes(150));
        _rejectAppend(longWindow, LiveInputs.WindowTiming.selector);
        _rejectSeal(0, LiveInputs.WindowOrder.selector);
        VM.warp(START + 41);
        _rejectAppend(longWindow, LiveInputs.WindowTiming.selector);
        VM.warp(START + 10);
        _append(longWindow, RELAYER_B);
        _rejectSeal(599, LiveInputs.WindowOrder.selector);
        _seal(600, RELAYER_A);
    }

    function testEarlyAcceptedWindowCannotBeSealedEarly() public {
        _begin();
        VM.warp(START + 8);
        _append(_packet(0, 0, 600, new bytes(150)), RELAYER_A);
        _rejectSeal(600, LiveInputs.WindowTiming.selector);
        VM.warp(START + 10);
        _seal(600, RELAYER_B);
    }

    function testLateSealAndExpiredSignature() public {
        _begin();
        VM.warp(START + 1);
        _append(_packet(0, 0, 4, hex"e4"), RELAYER_A);
        VM.warp(START + 32);
        _rejectSeal(4, LiveInputs.WindowTiming.selector);
        VM.warp(START + 2);
        (,,,, bytes32 prefix,) = journal.journals(ENTRY);
        bytes memory sig = _sign(journal.sealDigest(ENTRY, 4, prefix, uint64(START + 1)));
        VM.expectRevert(LiveInputs.Expired.selector);
        journal.seal(ENTRY, 4, uint64(START + 1), sig);
    }

    function testOtherWalletCannotBeginAndEntryIsBound() public {
        VM.prank(RELAYER_A);
        VM.expectRevert(LiveInputs.NotWallet.selector);
        journal.begin(ENTRY);
        VM.expectRevert(LiveInputs.InvalidEntry.selector);
        journal.begin(ENTRY + 1);
        ledger.markScored(ENTRY);
        VM.expectRevert(LiveInputs.InvalidEntry.selector);
        journal.begin(ENTRY);
        ledger.setEntry(ENTRY, wallet, keccak256("sealed seed"), journal.RULES_HASH());
        _begin();
        VM.expectRevert(LiveInputs.AlreadyBegun.selector);
        journal.begin(ENTRY);
    }

    function testJsCodecVector() public view {
        bytes32 domain = keccak256(
            abi.encode(
                journal.DOMAIN_TYPEHASH(),
                keccak256("PEPE RUN LiveInputs"),
                keccak256("1"),
                uint256(1),
                address(0x1111111111111111111111111111111111111111)
            )
        );
        require(domain == 0x93f823056501463ae8d604fc10944393b374359b0daec9024b5e1e9d81077ac7, "domain vector");
        bytes32 seed = 0x21f1d9a8b898564a1ec5b146ea407995c7586f4d3e4827bb923468f22774f159;
        bytes32 root = keccak256(
            abi.encode(
                journal.INIT_TAG(),
                domain,
                address(0x2222222222222222222222222222222222222222),
                uint256(7),
                address(0x3333333333333333333333333333333333333333),
                seed,
                journal.RULES_HASH(),
                uint64(START),
                uint256(100)
            )
        );
        require(root == 0x1b1a337c2288aea178ca76088972a43073feac84b27845fc44177e2a6ffd1b8d, "initial vector");
        bytes32 structHash = keccak256(
            abi.encode(
                journal.WINDOW_TYPEHASH(),
                uint256(7),
                uint32(0),
                uint32(0),
                uint16(4),
                keccak256(hex"e4"),
                root,
                uint64(START + 30)
            )
        );
        require(
            keccak256(abi.encodePacked(hex"1901", domain, structHash))
                == 0x4c39f471aa897dfdd4daae5826d2471d0162431cd31cb8eccb85c778eb591dfe,
            "window digest vector"
        );
        bytes32 link = keccak256(
            abi.encode(
                journal.LINK_TAG(),
                domain,
                uint256(7),
                uint16(0),
                uint32(0),
                uint16(4),
                keccak256(hex"e4"),
                root,
                uint64(START + 1),
                uint256(101)
            )
        );
        require(link == 0x5a91f83ff7be59420a3e38da7b849fabf87a6f5dc5b24033e0746ebd70e35a2e, "link vector");
    }
}
