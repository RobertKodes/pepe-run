// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RunVerifier} from "./RunVerifier.sol";
import {IArcadeToken} from "./arcade/IArcadeToken.sol";

/// @title RunArcade - PEPE RUN purchase, inventory and weekly jackpot ledger.
/// @notice Owner may only configure roles once and pause new purchases. No upgrade, no admin withdrawal, no discretionary winner, no payout veto.
///         Every purchase retains 50% in the weekly pot and sends 25% to the irrecoverable sink and 25% to DEV.
///         Tokens sent to the sink leave circulation permanently while totalSupply stays unchanged.
contract RunArcade {
    // ---------------------------------------------------------------- constants
    address private constant MAINNET_IMD = 0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7;
    address public constant SINK = 0x000000000000000000000000000000000000dEaD;
    address public constant DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;

    uint8 public constant ACTION_ENTRY = 1;
    uint8 public constant ACTION_SKIN = 2;
    uint8 public constant ACTION_ROYAL = 3;
    uint256 public constant SKU_CLASSIC = 0;
    uint256 public constant SKU_PERMANENT_LAST = 20;
    uint256 public constant SKU_ROYAL = 21;

    uint256 public constant EPOCH_ANCHOR = 331_200; // Sunday 1970-01-04 20:00 UTC
    uint256 public constant WEEK = 604_800;
    uint256 public constant ENTRY_CUTOFF_OFFSET = WEEK - 1_800; // 19:30 UTC Sunday

    /// @dev Mirrors game/replay-codec.mjs and game/engine.mjs for rules peperun-physics/2.
    ///      A score is floor(distanceMm / 1000), so this intentionally conservative bound is:
    ///      432,000 ticks * 18,000 mm/s / 60 ticks/s / 1,000 mm/m = 129,600 metres.
    uint256 public constant RUNTIME_TICK_CAP = 432_000;
    uint256 public constant ENGINE_MAX_SPEED_MM_PER_SECOND = 18_000;
    uint256 public constant ENGINE_TICKS_PER_SECOND = 60;
    uint256 public constant MILLIMETRES_PER_METER = 1_000;
    uint256 public constant MAX_SCORE_METERS =
        RUNTIME_TICK_CAP * ENGINE_MAX_SPEED_MM_PER_SECOND / ENGINE_TICKS_PER_SECOND / MILLIMETRES_PER_METER;

    // ---------------------------------------------------------------- immutables
    IArcadeToken public immutable IMD;
    RunVerifier public immutable VERIFIER;
    /// @notice The only rules hash accepted by this deployed ledger (RunVerifier's constant).
    bytes32 public constant RULES_HASH = 0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338; // == RunVerifier.RULES_HASH, enforced by the CR-01 codehash pin
    /// @notice IMD has 18 decimals; enforced in configureRoles.
    uint256 public constant UNIT = 1e18;
    uint256 public immutable GENESIS_EPOCH;
    /// @notice Deployer-chosen owner. Its only powers: configureRoles once, and pausing new purchases.
    address public immutable owner;

    // ---------------------------------------------------------------- storage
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

    struct Week {
        uint256 pot; // jackpot share + rollovers + absorbed donations credited to this week
        uint256 bestEntryId; // 0 = no verified score
        uint256 bestMeters;
        bool settled;
    }

    address public ADMISSION_AUTHORITY; // signs purchase admissions only; set once by configureRoles
    address public SCORE_AUTHORITY; // independent first score signer; set once
    address public REPLAY_VERIFIER; // independent second score signer; set once
    bool public rolesConfigured;
    /// @notice Pauses new purchases only. Scores, settlement and payouts never read it.
    bool public purchasesPaused;

    uint256 public lastEntryId;
    uint256 public nextUnsettledEpoch;
    uint256 public liabilities; // unsettled week pots plus unpaid winner amounts; equals token balance minus unabsorbed donations
    uint256 private _lock = 1;
    /// @notice CR-05: deferred winner payouts, counted inside liabilities until claimed.
    mapping(address => uint256) public unpaid;

    mapping(uint256 => Entry) private _entries;
    mapping(uint256 => Week) private _weeks;
    mapping(address => mapping(uint256 => bool)) public nonceUsed;
    mapping(address => uint256) public skinMask; // bit i set => permanent skin i owned (1..20)
    mapping(address => uint256) public royalEpochPlusOne; // epoch+1 of last Royal purchase (0 = never)
    /// @notice CR-04: each game-entry seed commitment may be recorded once. Uniqueness is not course
    ///         secrecy: the course seed is additionally bound to entry ID and the seed block hash.
    mapping(bytes32 => bool) public seedCommitmentUsed;

    // ---------------------------------------------------------------- events
    event AdmissionConsumed(
        uint256 indexed entryId,
        address indexed wallet,
        uint256 indexed epoch,
        uint8 action,
        uint256 sku,
        uint256 nonce,
        bytes32 seedCommitment,
        bytes32 rulesHash,
        bytes32 termsHash,
        bytes32 policyHash
    );
    event EntryPurchased(
        uint256 indexed entryId, address indexed wallet, uint256 indexed epoch, bool royal, uint256 price
    );
    event SkinPurchased(address indexed wallet, uint256 indexed sku, uint256 price);
    event RoyalPurchased(address indexed wallet, uint256 indexed epoch, uint256 price);
    /// @param burned Amount transferred to SINK. The field name is retained for existing indexers.
    event Distributed(uint256 indexed epoch, uint256 jackpot, uint256 burned, uint256 developer);
    event ScoreRecorded(
        uint256 indexed entryId,
        address indexed wallet,
        uint256 indexed epoch,
        uint256 distanceMeters,
        bytes32 replayHash
    );
    event WeekSettled(uint256 indexed epoch, uint256 indexed winnerEntryId, address indexed winner, uint256 amount);
    event JackpotRolledOver(uint256 indexed fromEpoch, uint256 indexed toEpoch, uint256 amount);
    event DonationAbsorbed(uint256 indexed epoch, uint256 amount);
    event RolesConfigured(
        address indexed admissionAuthority, address indexed scoreAuthority, address indexed replayVerifier
    );
    event PurchasesPausedSet(bool paused);
    event PayoutDeferred(uint256 indexed epoch, address indexed winner, uint256 amount);
    event PayoutClaimed(address indexed winner, uint256 amount);

    // ---------------------------------------------------------------- errors
    error InvalidRoles();
    error NothingUnpaid();
    error Reentrancy();
    error NotWallet();
    error WrongEpoch();
    error EntriesClosed();
    error NonceUsed();
    error BadAction();
    error SkinNotOwned();
    error AlreadyOwned();
    error RoyalActive();
    error TokenTransferFailed();
    error TokenSupplyChanged();
    error InvalidToken();
    error RulesHashMismatch();
    error UnknownEntry();
    error ScoreMismatch();
    error ScoreTooHigh();
    error AlreadyScored();
    error ScoreAfterClose();
    error WeekOpen();
    error OutOfOrder();
    error VerifierIdentity();
    error SeedCommitmentUsed();
    error NotOwner();
    error InvalidOwner();
    error RolesAlreadyConfigured();
    error RolesNotConfigured();
    error PurchasesPaused();
    error OnlySelf();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev Calls no contract and requires no code at any address, so it can be deployed before the
    ///      verifier or signers exist. All code/identity checks happen in configureRoles.
    constructor(RunVerifier verifier, address owner_, IArcadeToken token) {
        if (owner_ == address(0)) revert InvalidOwner();
        if (block.chainid == 1 && address(token) != MAINNET_IMD) revert InvalidToken();
        if (address(token) == address(0)) revert InvalidToken();
        VERIFIER = verifier;
        owner = owner_;
        IMD = token;
        GENESIS_EPOCH = epochOf(block.timestamp);
        nextUnsettledEpoch = GENESIS_EPOCH;
    }

    // ---------------------------------------------------------------- owner (only these two powers)
    /// @notice One-time role assignment. Three distinct code-free signers, none the sink or developer.
    function configureRoles(address admissionAuthority, address scoreAuthority, address replayVerifier)
        external
        onlyOwner
    {
        if (rolesConfigured) revert RolesAlreadyConfigured();
        if (
            address(VERIFIER).code.length == 0 || !_validSigner(admissionAuthority) || !_validSigner(scoreAuthority)
                || !_validSigner(replayVerifier) || admissionAuthority == scoreAuthority
                || admissionAuthority == replayVerifier || scoreAuthority == replayVerifier
        ) revert InvalidRoles();
        // CR-01: accept only the exact RunVerifier runtime compiled with this ledger. A permissive or
        // lookalike verifier (same ABI/RULES_HASH, different code) would let unsigned admissions and
        // scores through, so identity is enforced on-chain, not only by frontend pins.
        if (address(VERIFIER).codehash != keccak256(type(RunVerifier).runtimeCode)) revert VerifierIdentity();
        if (address(IMD).code.length == 0 || IMD.decimals() != 18) revert InvalidToken();
        ADMISSION_AUTHORITY = admissionAuthority;
        SCORE_AUTHORITY = scoreAuthority;
        REPLAY_VERIFIER = replayVerifier;
        rolesConfigured = true;
        emit RolesConfigured(admissionAuthority, scoreAuthority, replayVerifier);
    }

    /// @notice Pause or resume new purchases only. Never affects scores, settlement or payouts.
    function setPurchasesPaused(bool paused) external onlyOwner {
        purchasesPaused = paused;
        emit PurchasesPausedSet(paused);
    }

    // ---------------------------------------------------------------- views
    function epochOf(uint256 t) public pure returns (uint256) {
        return (t - EPOCH_ANCHOR) / WEEK;
    }

    function currentEpoch() public view returns (uint256) {
        return epochOf(block.timestamp);
    }

    function epochStart(uint256 epoch) public pure returns (uint256) {
        return EPOCH_ANCHOR + epoch * WEEK;
    }

    function epochEnd(uint256 epoch) public pure returns (uint256) {
        return epochStart(epoch) + WEEK;
    }

    function entryCutoff(uint256 epoch) public pure returns (uint256) {
        return epochStart(epoch) + ENTRY_CUTOFF_OFFSET;
    }

    function priceOf(uint8 action) public view returns (uint256) {
        if (action == ACTION_ENTRY) return UNIT;
        if (action == ACTION_SKIN) return 5 * UNIT;
        if (action == ACTION_ROYAL) return 10 * UNIT;
        revert BadAction();
    }

    function ownsSkin(address wallet, uint256 sku) public view returns (bool) {
        if (sku == SKU_CLASSIC) return true;
        if (sku > SKU_PERMANENT_LAST) return false;
        return skinMask[wallet] & (1 << sku) != 0;
    }

    function royalActive(address wallet) public view returns (bool) {
        return royalEpochPlusOne[wallet] == currentEpoch() + 1;
    }

    function entryOf(uint256 entryId) external view returns (Entry memory) {
        return _entries[entryId];
    }

    function weekOf(uint256 epoch) external view returns (Week memory) {
        return _weeks[epoch];
    }

    // ---------------------------------------------------------------- purchases
    /// @notice Buy a game entry (action 1, sku = owned skin or 0), a permanent skin (action 2, sku 1..20)
    ///         or Royal for the current week (action 3, sku 21). Requires an exact IMD approval of priceOf(action).
    /// @return entryId the new entry ID for action 1, otherwise 0.
    function purchase(RunVerifier.Admission calldata a, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 entryId)
    {
        if (!rolesConfigured) revert RolesNotConfigured();
        if (purchasesPaused) revert PurchasesPaused();
        if (msg.sender != a.wallet) revert NotWallet();
        uint256 epoch = currentEpoch();
        if (a.epoch != epoch) revert WrongEpoch();
        if (a.action != ACTION_SKIN && block.timestamp >= entryCutoff(epoch)) revert EntriesClosed();
        if (nonceUsed[a.wallet][a.nonce]) revert NonceUsed();
        if (a.rulesHash != RULES_HASH) revert RulesHashMismatch();
        VERIFIER.verifyAdmission(a, ADMISSION_AUTHORITY, signature);
        nonceUsed[a.wallet][a.nonce] = true;

        uint256 price = priceOf(a.action);
        if (a.action == ACTION_ENTRY) {
            if (!ownsSkin(a.wallet, a.sku)) revert SkinNotOwned();
            if (seedCommitmentUsed[a.seedCommitment]) revert SeedCommitmentUsed();
            seedCommitmentUsed[a.seedCommitment] = true;
            entryId = ++lastEntryId;
            bool royal = royalActive(a.wallet);
            _entries[entryId] = Entry({
                wallet: a.wallet,
                epoch: uint64(epoch),
                royal: royal,
                scored: false,
                entryBlock: uint64(block.number),
                skin: a.sku,
                seedCommitment: a.seedCommitment,
                rulesHash: a.rulesHash
            });
            emit EntryPurchased(entryId, a.wallet, epoch, royal, price);
        } else if (a.action == ACTION_SKIN) {
            if (a.sku == SKU_CLASSIC || a.sku > SKU_PERMANENT_LAST) revert BadAction();
            if (skinMask[a.wallet] & (1 << a.sku) != 0) revert AlreadyOwned();
            skinMask[a.wallet] |= 1 << a.sku;
            emit SkinPurchased(a.wallet, a.sku, price);
        } else if (a.action == ACTION_ROYAL) {
            if (a.sku != SKU_ROYAL) revert BadAction();
            if (royalEpochPlusOne[a.wallet] == epoch + 1) revert RoyalActive();
            royalEpochPlusOne[a.wallet] = epoch + 1;
            emit RoyalPurchased(a.wallet, epoch, price);
        } else {
            revert BadAction();
        }
        emit AdmissionConsumed(
            entryId, a.wallet, epoch, a.action, a.sku, a.nonce, a.seedCommitment, a.rulesHash, a.termsHash, a.policyHash
        );
        _collect(a.wallet, epoch, price);
    }

    function _collect(address payer, uint256 epoch, uint256 price) private {
        uint256 jackpot = price / 2;
        uint256 sunk = price / 4;
        uint256 developer = price / 4;

        uint256 balanceBefore = IMD.balanceOf(address(this));
        uint256 sinkBefore = IMD.balanceOf(SINK);
        uint256 developerBefore = IMD.balanceOf(DEV);
        uint256 payerBefore = IMD.balanceOf(payer);
        uint256 supplyBefore = IMD.totalSupply();

        // purchase holds the reentrancy lock; retain these before/after snapshots to reject taxed tokens.
        // slither-disable-next-line reentrancy-balance
        _call(abi.encodeCall(IArcadeToken.transferFrom, (payer, address(this), price)));
        if (
            IMD.balanceOf(address(this)) != balanceBefore + price || payerBefore < price
                || IMD.balanceOf(payer) != payerBefore - price
        ) revert TokenTransferFailed();
        if (IMD.totalSupply() != supplyBefore) revert TokenSupplyChanged();

        // The same lock covers both split transfers; the real balance delta is part of the accounting invariant.
        // slither-disable-next-line reentrancy-balance
        _call(abi.encodeCall(IArcadeToken.transfer, (SINK, sunk)));
        if (IMD.balanceOf(address(this)) != balanceBefore + price - sunk) revert TokenTransferFailed();
        if (IMD.totalSupply() != supplyBefore) revert TokenSupplyChanged();

        _call(abi.encodeCall(IArcadeToken.transfer, (DEV, developer)));
        // The developer's own purchases debit its wallet before it receives its share.
        if (
            IMD.balanceOf(address(this)) != balanceBefore + jackpot
                || IMD.balanceOf(SINK) != sinkBefore - (payer == SINK ? price : 0) + sunk
                || IMD.balanceOf(DEV) != developerBefore - (payer == DEV ? price : 0) + developer
        ) revert TokenTransferFailed();
        if (IMD.totalSupply() != supplyBefore) revert TokenSupplyChanged();

        _weeks[epoch].pot += jackpot;
        liabilities += jackpot;
        emit Distributed(epoch, jackpot, sunk, developer);
    }

    // ---------------------------------------------------------------- scores
    /// @notice Record a doubly-signed score for a recorded entry. Anyone may relay it.
    function submitScore(
        RunVerifier.Score calldata s,
        bytes calldata scoreAuthoritySignature,
        bytes calldata replaySignature
    ) external nonReentrant {
        uint256 entryId = uint256(s.sessionId);
        Entry storage e = _entries[entryId];
        if (e.wallet == address(0)) revert UnknownEntry();
        if (e.scored) revert AlreadyScored();
        if (
            s.wallet != e.wallet || s.epoch != e.epoch || s.royal != e.royal || s.seedCommitment != e.seedCommitment
                || s.rulesHash != e.rulesHash
        ) revert ScoreMismatch();
        if (block.timestamp >= epochEnd(e.epoch)) revert ScoreAfterClose();
        if (s.distanceMeters > MAX_SCORE_METERS) revert ScoreTooHigh();
        VERIFIER.verifyScore(s, SCORE_AUTHORITY, REPLAY_VERIFIER, scoreAuthoritySignature, replaySignature);
        e.scored = true;

        Week storage w = _weeks[e.epoch];
        if (
            w.bestEntryId == 0 || s.distanceMeters > w.bestMeters
                || (s.distanceMeters == w.bestMeters && entryId < w.bestEntryId)
        ) {
            w.bestEntryId = entryId;
            w.bestMeters = s.distanceMeters;
        }
        emit ScoreRecorded(entryId, e.wallet, e.epoch, s.distanceMeters, s.replayHash);
    }

    // ---------------------------------------------------------------- settlement
    /// @notice Permissionless, O(1): settles the oldest unsettled closed week. Pays the whole pot to the
    ///         winner's wallet, or rolls it into the following week if there is no verified score.
    function settle() external nonReentrant returns (uint256 epoch) {
        epoch = nextUnsettledEpoch;
        if (block.timestamp < epochEnd(epoch)) revert WeekOpen();
        Week storage w = _weeks[epoch];
        w.settled = true;
        nextUnsettledEpoch = epoch + 1;
        uint256 amount = w.pot;
        if (w.bestEntryId == 0) {
            w.pot = 0;
            _weeks[epoch + 1].pot += amount;
            emit JackpotRolledOver(epoch, epoch + 1, amount);
            return epoch;
        }
        address winner = _entries[w.bestEntryId].wallet;
        w.pot = 0;
        emit WeekSettled(epoch, w.bestEntryId, winner, amount);
        if (amount == 0) return epoch;
        // CR-05: a failed or inexact payout never stalls the queue; the unpaid remainder stays a liability.
        // Effects before interactions keep the pot accounted out while the token executes. If
        // delivery is false, reverts, or changes either balance by the wrong amount, the isolated
        // self-call rolls back the token operation and the full liability is restored below.
        liabilities -= amount;
        try this._deliverExact(winner, amount) {
            return epoch;
        } catch {
            unpaid[winner] += amount;
            liabilities += amount;
            emit PayoutDeferred(epoch, winner, amount);
        }
    }

    /// @dev The self-call gives settlement a rollback boundary for a failed or inexact IMD payment.
    ///      Only this contract can invoke it; callers cannot bypass purchase, claim, or settlement rules.
    function _deliverExact(address winner, uint256 amount) external {
        if (msg.sender != address(this)) revert OnlySelf();
        uint256 arcadeBefore = IMD.balanceOf(address(this));
        uint256 winnerBefore = IMD.balanceOf(winner);
        // Only settlement can self-call here, while settle holds nonReentrant; exact deltas detect short credit.
        // slither-disable-next-line reentrancy-balance
        _call(abi.encodeCall(IArcadeToken.transfer, (winner, amount)));
        uint256 arcadeAfter = IMD.balanceOf(address(this));
        uint256 winnerAfter = IMD.balanceOf(winner);
        if (
            arcadeAfter > arcadeBefore || arcadeBefore - arcadeAfter != amount || winnerAfter < winnerBefore
                || winnerAfter - winnerBefore != amount
        ) revert TokenTransferFailed();
    }

    /// @notice Permissionless retry of a deferred payout; pays exactly the recorded amount to `winner` only.
    function claim(address winner) external nonReentrant returns (uint256 amount) {
        amount = unpaid[winner];
        if (amount == 0) revert NothingUnpaid();
        unpaid[winner] = 0;
        liabilities -= amount;
        uint256 bal0 = IMD.balanceOf(address(this));
        uint256 win0 = IMD.balanceOf(winner);
        // claim holds nonReentrant; these snapshots ensure a claim cannot clear more than delivered.
        // slither-disable-next-line reentrancy-balance
        _call(abi.encodeCall(IArcadeToken.transfer, (winner, amount)));
        if (IMD.balanceOf(address(this)) + amount != bal0 || IMD.balanceOf(winner) != win0 + amount) {
            revert TokenTransferFailed();
        }
        emit PayoutClaimed(winner, amount);
    }

    /// @notice Permissionless: credits IMD sent directly to this contract to the current week's pot.
    function absorbDonations() external nonReentrant returns (uint256 amount) {
        uint256 bal = IMD.balanceOf(address(this));
        if (bal <= liabilities) return 0;
        amount = bal - liabilities;
        uint256 epoch = currentEpoch();
        _weeks[epoch].pot += amount;
        liabilities += amount;
        emit DonationAbsorbed(epoch, amount);
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = address(IMD).call(data);
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) {
            revert TokenTransferFailed();
        }
    }

    /// @dev RunVerifier uses ecrecover and does not implement contract-wallet signatures.
    function _validSigner(address signer) private view returns (bool) {
        return signer != address(0) && signer != SINK && signer != DEV && signer.code.length == 0;
    }
}
