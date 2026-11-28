import { compareScores } from '../../backend/protocol/schedule.mjs';
import { fail } from './validation.mjs';

export const emptyWeek = epoch => ({ epoch: String(epoch), purchases: 0, scoredRuns: 0,
  jackpotContributions: '0', sinkContribution: '0', developerContribution: '0', donations: '0', rolledIn: '0',
  pot: '0', leader: null, settlement: null });
export const emptyProfile = wallet => ({ wallet, purchases: 0, entries: 0, scoredRuns: 0, best: null,
  sinkContribution: '0', jackpotContribution: '0', developerContribution: '0', wins: 0, winnings: '0' });
export const emptyLaunchStatus = () => ({ rolesConfigured: false, admissionAuthority: null, scoreAuthority: null,
  replayVerifier: null, purchasesPaused: false });
export const emptyUnpaid = wallet => ({ wallet, unpaid: '0', deferred: '0', claimed: '0', pending: [] });
const add = (a, b) => (BigInt(a) + BigInt(b)).toString();
const coords = e => ({ eventId: e.id, txHash: e.txHash, logIndex: e.logIndex, blockNumber: e.blockNumber, blockHash: e.blockHash });
const requireFact = condition => { if (!condition) fail('SOURCE_INVARIANT'); };

/** Apply one already validated canonical log. set() captures before-images in the caller's transaction.
 * No side effects, signatures, chain writes, permissions or arbitrary winners are possible here.
 */
export function reduceEvent(e, { get, set, distributionOwner }) {
  const a = e.args, proof = coords(e);
  const week = epoch => get('week', String(epoch)) ?? emptyWeek(epoch);
  const profile = wallet => get('profile', wallet) ?? emptyProfile(wallet);
  const putWeek = w => set('week', w.epoch, w);
  const putProfile = p => set('profile', p.wallet, p);
  switch (e.name) {
    case 'EntryPurchased': {
      requireFact(!get('entry', a.entryId));
      set('entry', a.entryId, { entryId: a.entryId, wallet: a.wallet, epoch: a.epoch, royal: a.royal,
        skin: 0, price: a.price, ...proof });
      const p = profile(a.wallet); p.entries++; putProfile(p);
      break;
    }
    case 'AdmissionConsumed': {
      if (Number(a.action) !== 1) break;
      const entry = get('entry', a.entryId);
      requireFact(entry && entry.wallet === a.wallet && entry.epoch === a.epoch && entry.txHash === e.txHash);
      set('entry', a.entryId, { ...entry, skin: Number(a.sku), nonce: a.nonce,
        seedCommitment: a.seedCommitment, rulesHash: a.rulesHash });
      break;
    }
    case 'SkinPurchased':
      requireFact(Number(a.sku) >= 1 && Number(a.sku) <= 20 && !get('skin', a.wallet + ':' + a.sku));
      set('skin', a.wallet + ':' + a.sku, { wallet: a.wallet, sku: Number(a.sku), price: a.price, ...proof });
      break;
    case 'RoyalPurchased':
      requireFact(!get('royal', a.wallet + ':' + a.epoch));
      set('royal', a.wallet + ':' + a.epoch, { wallet: a.wallet, epoch: a.epoch, price: a.price, ...proof });
      break;
    case 'Distributed': {
      const wallet = distributionOwner(e), w = week(a.epoch), p = profile(wallet);
      const totals = get('total', 'arcade') ?? { purchases: 0, sinkContribution: '0', jackpotContribution: '0', developerContribution: '0' };
      requireFact(BigInt(a.jackpot) === 2n * BigInt(a.burned) && a.burned === a.developer && !w.settlement);
      w.purchases++; w.jackpotContributions = add(w.jackpotContributions, a.jackpot);
      w.sinkContribution = add(w.sinkContribution, a.burned); w.developerContribution = add(w.developerContribution, a.developer);
      w.pot = add(w.pot, a.jackpot); putWeek(w);
      for (const v of [p, totals]) {
        v.purchases++; v.sinkContribution = add(v.sinkContribution, a.burned);
        v.jackpotContribution = add(v.jackpotContribution, a.jackpot); v.developerContribution = add(v.developerContribution, a.developer);
      }
      putProfile(p); set('total', 'arcade', totals);
      break;
    }
    case 'ScoreRecorded': {
      const entry = get('entry', a.entryId), w = week(a.epoch), p = profile(a.wallet);
      requireFact(entry && entry.wallet === a.wallet && entry.epoch === a.epoch && !w.settlement && !get('score', a.entryId));
      const score = { entryId: a.entryId, wallet: a.wallet, epoch: a.epoch, royal: entry.royal,
        distanceMeters: Number(a.distanceMeters), replayHash: a.replayHash, ...proof };
      requireFact(Number.isSafeInteger(score.distanceMeters) && score.distanceMeters >= 0 && score.distanceMeters <= 129600);
      set('score', a.entryId, score); w.scoredRuns++; p.scoredRuns++;
      const leader = { entryId: score.entryId, wallet: score.wallet, distanceMeters: score.distanceMeters, royal: score.royal };
      if (!w.leader || compareScores(leader, w.leader) < 0) w.leader = leader;
      if (!p.best || compareScores(leader, p.best) < 0) p.best = { ...leader, epoch: a.epoch };
      putWeek(w); putProfile(p); break;
    }
    case 'DonationAbsorbed': {
      const w = week(a.epoch); requireFact(!w.settlement);
      w.donations = add(w.donations, a.amount); w.pot = add(w.pot, a.amount); putWeek(w); break;
    }
    case 'WeekSettled':
    case 'JackpotRolledOver': {
      const won = e.name === 'WeekSettled', epoch = won ? a.epoch : a.fromEpoch, w = week(epoch);
      requireFact(!w.settlement && w.pot === a.amount);
      if (won) requireFact(w.leader && w.leader.entryId === a.winnerEntryId && w.leader.wallet === a.winner);
      else requireFact(!w.leader && BigInt(a.toEpoch) === BigInt(epoch) + 1n);
      const settlement = { epoch, kind: won ? 'won' : 'rolled', amount: a.amount,
        winnerEntryId: won ? a.winnerEntryId : null, winner: won ? a.winner : null,
        distanceMeters: won ? w.leader.distanceMeters : null, royal: won ? w.leader.royal : null,
        toEpoch: won ? null : a.toEpoch, payoutShareBps: 10000, payoutStatus: won ? 'paid' : null, ...proof };
      w.pot = '0'; w.settlement = settlement; putWeek(w); set('settlement', epoch, settlement);
      if (won) { const p = profile(a.winner); p.wins++; p.winnings = add(p.winnings, a.amount); putProfile(p); }
      else { const next = week(a.toEpoch); requireFact(!next.settlement); next.rolledIn = add(next.rolledIn, a.amount); next.pot = add(next.pot, a.amount); putWeek(next); }
      break;
    }
    case 'RolesConfigured': {
      const status = get('config', 'launch') ?? emptyLaunchStatus();
      requireFact(!status.rolesConfigured);
      set('config', 'launch', { ...status, rolesConfigured: true, admissionAuthority: a.admissionAuthority,
        scoreAuthority: a.scoreAuthority, replayVerifier: a.replayVerifier, rolesConfiguredAt: proof });
      break;
    }
    case 'PurchasesPausedSet': {
      const status = get('config', 'launch') ?? emptyLaunchStatus();
      set('config', 'launch', { ...status, purchasesPaused: a.paused, purchasesPausedAt: proof });
      break;
    }
    case 'PayoutDeferred': {
      const w = week(a.epoch);
      requireFact(w.settlement && w.settlement.kind === 'won' && w.settlement.winner === a.winner && w.settlement.amount === a.amount);
      w.settlement = { ...w.settlement, payoutStatus: 'deferred' }; putWeek(w); set('settlement', a.epoch, w.settlement);
      const u = get('unpaid', a.winner) ?? emptyUnpaid(a.winner);
      u.unpaid = add(u.unpaid, a.amount); u.deferred = add(u.deferred, a.amount);
      u.pending = [...u.pending, { epoch: a.epoch, remaining: a.amount }];
      set('unpaid', a.winner, u);
      break;
    }
    case 'PayoutClaimed': {
      const u = get('unpaid', a.winner);
      requireFact(u && BigInt(u.unpaid) >= BigInt(a.amount));
      let remaining = BigInt(a.amount);
      const pending = u.pending.map(entry => ({ ...entry }));
      for (const entry of pending) {
        if (remaining <= 0n) break;
        const available = BigInt(entry.remaining), take = available < remaining ? available : remaining;
        entry.remaining = (available - take).toString(); remaining -= take;
        if (entry.remaining === '0') {
          const w = week(entry.epoch);
          if (w.settlement && w.settlement.winner === a.winner) {
            w.settlement = { ...w.settlement, payoutStatus: 'claimed' }; putWeek(w); set('settlement', entry.epoch, w.settlement);
          }
        }
      }
      requireFact(remaining === 0n);
      set('unpaid', a.winner, { ...u, unpaid: (BigInt(u.unpaid) - BigInt(a.amount)).toString(),
        claimed: add(u.claimed, a.amount), pending: pending.filter(entry => entry.remaining !== '0') });
      break;
    }
    default: fail('UNSUPPORTED_EVENT');
  }
}
