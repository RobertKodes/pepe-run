# PEPE RUN release gates

The free-site candidate is reproducible and the delivered readiness state is
blocked. The paid release is blocked independently. See the
[publication handoff](publication.md), [readiness ledger](readiness.json),
[execution record](execution.json) and [audit dispositions](../audit/triage/ledger.md).
The operations checker verifies evidence and closure of the gates in this
checkout. Its result carries no release approval.

## Product rules

Prices are 1 IMD per game, 5 IMD per permanent skin and 10 IMD for Royal. Each
purchase routes 50% to the weekly jackpot, 25% by direct transfer to
`0x000000000000000000000000000000000000dEaD` and 25% to developer wallet
`0x83027AD9d0D5374335086c539dADD1db983441B0`. The sink removes tokens from
circulation and **totalSupply remains unchanged**. The ABI's legacy
`Distributed.burned` field reports the sink amount. The week closes Sunday at
20:00 UTC. Entry and Royal purchases close at 19:30 UTC, with earlier admission
budgeting off chain. Highest verified score wins the full pot, lower entry ID
breaks ties, and an empty week rolls over. There are 20 permanent skins plus
Classic. Royal adds one life per run during its purchase week and expires at
close. Disclose the Royal advantage and the developer wallet's ability to play
and win. Purchases require valid admission. Anyone can settle. The deployed
design has no owner withdrawal, discretionary payment, free grant, NFT or new
token. The two score keys retain the power documented in F-01 and F-02. Disclose
non-IMD and bridged-token/OFT risks before enabling any approved swap.

## Free-site evidence

Public release needs rights clearance, an authorized DNS/TLS/hosting operator,
browser and physical-device evidence on the candidate, human listening and
resolution or evidenced review of BR-04. Capture exact hosted-byte and header
evidence after staging and after promoting. BR-10 and BR-11 remain open.
The default build provides local practice. Its API origin and swap policy are
empty and its contract addresses and signer fields are null.

## Paid-play evidence

1. Fix and independently retest native paid input BR-05 and the score,
   availability and canonical-recovery issues in the triage ledger. Close
   CR-ASSEMBLY by proving all four recovery sinks, live archive gating and
   readiness under a mounted reorg. The native replay experiment leaves the
   contract's two-signature authority in place. Fresh-build
   both contracts, replace the stale prepared artifacts and browser pins under
   CR-10/SR-11, and obtain an external audit of the resulting bytecode and
   integrated application. The contract and system review records disclose
   contributor conflicts.
2. Assign independent organizations/operators for admission, score authority,
   replay authority and witness. Record their public signing identities as
   applicable, attested custody, role isolation, least-privilege KMS/HSM policy,
   backup/fencing and key-compromise procedures. Name the independent deployer,
   keeper/settlement signer, database and API operators and incident contacts.
   Fund keeper gas and monitor permissionless settlement at the Sunday close.
   Keep bearer credentials, KMS authorization, peer HMAC keys, RPC access and
   hardware-wallet/keystore credentials in operator-managed secret storage.
   Withhold admission-signing capability pending clearance. On-chain admission
   authority still controls access after deployment even if an API is closed.
3. Validate HTTPS hosting, DNS/TLS control, API origin and authenticated peer
   transport. Provision single-writer SQLite, encrypted data/WAL/backups,
   audited access and a verified restore drill including outbox/replay
   reconciliation. Verify two independent finalized Ethereum RPC operators,
   archive access for the fork, quorum/disagreement handling, capacity and
   latency under concurrent witness/load and recovery. Keep the composition in
   observer mode pending clearance. Use the existing
   [composition settings and peer contracts](../integration/README.md) for
   private service configuration.
4. Obtain the requester's existing Sepolia ERC-20 address and designation,
   distinct public deployer and signer addresses and operator names, funded
   rehearsal accounts and RPCs. Review the deployment config and
   [transaction sequence](../deployment.md) with real operator wallets.
   Chain 11155111 requires finalized creation receipts for RunVerifier then
   RunArcade, verified runtime/constructor immutables and explorer artifacts,
   approvals and skin/Royal/entry purchases, witnessed score relay, winner
   settlement, Royal expiry and a funded empty-week rollover. Retain transaction
   and block hashes and the live verifier output. A rehearsal crosses two weekly
   closes. Chain 1 uses the pinned mainnet IMD
   `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7`; its deployment addresses
   and operator values remain unset. Fresh arcade, contract audit, integration
   and swap fork results supplement the Sepolia receipts. See the
   [execution record](execution.json) for the current handoff's fork results
   and the contract review for the earlier arcade and audit forks.
5. Obtain legal review for operator/market and jurisdiction eligibility,
   gambling or prize/skill-game classification, age and location checks,
   sanctions, privacy and evidence retention, consumer terms, fees, Royal,
   bots, score withholding, developer participation and immutable payout limits.
   Publish approved terms/privacy hashes and a reviewed eligibility policy with
   provider/expiry evidence. Clear all six media packs, underlying rights and
   PEPE branding for the contemplated use. Swap additionally requires a real
   separately approved eligibility and route policy, real wallet validation
   and current market evidence.

Do not populate release settings from fixtures. Record authenticated references,
hashes, independent verifiers and validity windows for real evidence. Missing,
expired, inconsistent or reorg-quarantined evidence prevents approval.
