// PEPE RUN arcade server core: purchase admissions, seed reveal, replay verification, score signing,
// score relay, weekly settlement keeper and the read model (leaderboard, history, player stats).
//
// Paid runs are played locally in the browser at full frame rate. The server stays authoritative:
//   1. quote   - signs the on-chain Admission and commits to a secret seed before payment;
//   2. start   - after the entry is mined, derives the course seed from the secret and a later block hash
//                and reveals it once. A real-time clock starts at the reveal;
//   3. submit  - replays the recorded inputs with the same deterministic engine, checks the run could have
//                been played in real time since the reveal, signs the score with both score keys and relays it.
// The contract accepts a score only with both signatures, so a run the engine did not produce is never signed.
import { randomBytes } from 'node:crypto';
import {
  keccak256, keccakText, isHex, admissionDigest, scoreDigest, seedCommitment, deriveSeed, sessionIdOf,
} from '../backend/protocol/hashing.mjs';
import { replay, scoreOf, decodeInputs, createRun, TICK_RATE } from '../game/engine.mjs';
import { calldata, decodeLog, epochOf, epochEnd, entryCutoff, epochStart } from './chain.mjs';

export class ApiError extends Error {
  constructor(code, status = 400, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}
const fail = (code, status, detail) => { throw new ApiError(code, status, detail); };

const ZERO32 = '0x' + '0'.repeat(64);
const ACTION = Object.freeze({ ENTRY: 1, SKIN: 2, ROYAL: 3 });
const PRICE = Object.freeze({ 1: 1n, 2: 5n, 3: 10n });
const UNIT = 10n ** 18n;
const SEED_BLOCK_OFFSET = 2;
export const MAX_PAID_TICKS = 432_000;        // contract RUNTIME_TICK_CAP (2 hours)
export const PRACTICE_BOARD_SIZE = 100;
const MAX_PRACTICE_TICKS = 60 * 60 * 30;      // 30 minutes of practice replay is verified at most
const address = (v) => (isHex(v, 20) && BigInt(v) !== 0n ? v.toLowerCase() : fail('INVALID_WALLET'));

/**
 * @param o.chain   createChain() instance
 * @param o.store   createStore() instance
 * @param o.keys    { admission, score, replay, relay? } key objects from keys.mjs
 * @param o.now     wall clock in ms (injectable for tests)
 */
export function createArcade({ chain, store, keys, now = () => Date.now(), confirmations = 2, graceSeconds = 25,
  termsHash = keccakText('PEPE RUN terms v1'), policyHash = keccakText('PEPE RUN policy v1'), reorgDepth = 2, logChunk = 2000,
  deploymentBlock = 0, log = () => {} }) {
  const db = store.data;
  const domain = { chainId: chain.chainId, ledger: chain.arcade };
  let rulesHash = null, roles = null, lastSync = 0, stateCache = null, settling = false;

  /** Check the deployed contract is the one this server's keys and engine belong to. Throws when it is not. */
  async function init() {
    if (await chain.rpcChainId() !== chain.chainId) throw new Error('RPC is on the wrong chain');
    if ((await chain.code(chain.arcade)) === '0x') throw new Error('No contract code at the arcade address');
    rulesHash = await chain.bytes32('RULES_HASH()');
    roles = {
      admissionAuthority: await chain.address('ADMISSION_AUTHORITY()'),
      scoreAuthority: await chain.address('SCORE_AUTHORITY()'),
      replayVerifier: await chain.address('REPLAY_VERIFIER()'),
    };
    const mine = { admissionAuthority: keys.admission.address, scoreAuthority: keys.score.address, replayVerifier: keys.replay.address };
    for (const [role, addr] of Object.entries(mine)) {
      if (roles[role] !== addr) throw new Error(`On-chain ${role} is ${roles[role]}, but this server holds the key for ${addr}`);
    }
    if (db.index.cursor === null) db.index.cursor = deploymentBlock - 1;
    return { rulesHash, roles };
  }

  // ------------------------------------------------------------------ purchases
  async function quote({ wallet, action, sku = 0, playKeyHash }) {
    wallet = address(wallet);
    if (![1, 2, 3].includes(action)) fail('INVALID_ACTION');
    if (!Number.isInteger(sku) || sku < 0 || sku > 21) fail('INVALID_SKU');
    if (action === ACTION.SKIN && (sku < 1 || sku > 20)) fail('INVALID_SKU');
    if (action === ACTION.ROYAL && sku !== 21) fail('INVALID_SKU');
    if (action === ACTION.ENTRY && sku > 20) fail('INVALID_SKU');
    const head = await chain.head();
    const epoch = epochOf(head.timestamp);
    if (action !== ACTION.SKIN && head.timestamp >= entryCutoff(epoch)) fail('ENTRIES_CLOSED', 409);
    if (await chain.bool('purchasesPaused()')) fail('PURCHASES_PAUSED', 409);
    const nonce = BigInt('0x' + randomBytes(16).toString('hex')).toString();
    const expiry = Math.max(head.timestamp, Math.floor(now() / 1000)) + 1800;
    let commitment = ZERO32;
    if (action === ACTION.ENTRY) {
      if (!isHex(playKeyHash, 32)) fail('INVALID_PLAY_KEY');
      const seedSecret = '0x' + randomBytes(32).toString('hex');
      commitment = seedCommitment({ ...domain, wallet, nonce, seedSecret });
      db.quotes[commitment] = { wallet, nonce, seedSecret, playKeyHash: playKeyHash.toLowerCase(), expiry, entryId: null };
      store.save();
    }
    const admission = { wallet, action, sku: String(sku), epoch: String(epoch), nonce, expiry: String(expiry), rulesHash, termsHash, policyHash, seedCommitment: commitment };
    const signature = await keys.admission.signDigest(admissionDigest(domain, admission));
    return { admission, signature, price: (PRICE[action] * UNIT).toString(), arcade: chain.arcade };
  }

  // ------------------------------------------------------------------ paid run
  function authorize(run, playKey) {
    if (!isHex(playKey, 32) || keccak256(playKey) !== run.playKeyHash) fail('NOT_YOUR_RUN', 403);
  }

  /** Reveal the course seed for a mined entry. Idempotent: the clock starts at the first reveal only. */
  async function start({ entryId, playKey }) {
    if (typeof entryId !== 'string' || !/^[1-9][0-9]{0,30}$/.test(entryId)) fail('INVALID_ENTRY');
    let run = db.runs[entryId];
    if (run) {
      authorize(run, playKey);
      if (run.submitted) return { status: 'submitted', result: publicResult(run) };
      return { status: 'ready', ...publicRun(run) };
    }
    const e = await chain.entry(entryId);
    if (BigInt(e.wallet) === 0n) fail('UNKNOWN_ENTRY', 404);
    if (e.scored) fail('ALREADY_SCORED', 409);
    const q = db.quotes[e.seedCommitment];
    if (!q) fail('UNKNOWN_ENTRY', 404);
    if (!isHex(playKey, 32) || keccak256(playKey) !== q.playKeyHash) fail('NOT_YOUR_RUN', 403);
    const head = await chain.head();
    if (epochOf(head.timestamp) !== e.epoch) fail('WEEK_CLOSED', 409);
    const seedBlock = e.entryBlock + SEED_BLOCK_OFFSET;
    const ready = seedBlock + confirmations;
    if (head.number < ready) return { status: 'waiting', blocksLeft: ready - head.number };
    const seedBlockHash = await chain.blockHash(seedBlock);
    if (!seedBlockHash) return { status: 'waiting', blocksLeft: 1 };
    const { seed } = deriveSeed({ ...domain, wallet: e.wallet, nonce: q.nonce, entryId, entryBlock: e.entryBlock, seedSecret: q.seedSecret,
      seedBlockNumber: seedBlock, seedBlockHash, seedCommitment: e.seedCommitment, finalized: true });
    run = db.runs[entryId] = {
      entryId, wallet: e.wallet, epoch: e.epoch, royal: e.royal, skin: e.skin, seedCommitment: e.seedCommitment,
      playKeyHash: q.playKeyHash, seed, seedBlock, seedBlockHash, startedAt: now(), submitted: false,
    };
    q.entryId = entryId;
    store.save();
    log('run-start', { entryId, wallet: e.wallet });
    return { status: 'ready', ...publicRun(run) };
  }
  const publicRun = (run) => ({ entryId: run.entryId, seed: run.seed, royal: run.royal, skin: run.skin, epoch: run.epoch,
    startedAt: run.startedAt, serverNow: now(), graceSeconds, weekEndsAt: epochEnd(run.epoch) * 1000 });
  const publicResult = (run) => ({ entryId: run.entryId, distanceMeters: run.distanceMeters, ticks: run.ticks, royalUsed: run.royalUsed,
    score: run.score, scoreAuthoritySignature: run.signatures?.[0], replaySignature: run.signatures?.[1],
    calldata: run.calldata, arcade: chain.arcade, txHash: run.txHash ?? null, relayError: run.relayError ?? null });

  /** Verify a finished run by replay, sign it with both score keys and relay it on-chain. */
  async function submit({ entryId, playKey, inputs }) {
    const run = db.runs[entryId];
    if (!run) fail('RUN_NOT_STARTED', 404);
    authorize(run, playKey);
    if (run.submitted) {
      if (!run.txHash && keys.relay) await relay(run);
      return publicResult(run);
    }
    let masks;
    try { masks = decodeInputs(inputs, MAX_PAID_TICKS); } catch { fail('INVALID_REPLAY'); }
    const result = replay(run.seed, run.royal, masks);
    if (result.trailingInputs !== 0) fail('INVALID_REPLAY', 400, 'inputs continue after the run ended');
    if (result.state.alive && result.ticks < MAX_PAID_TICKS) fail('RUN_NOT_FINISHED', 400);
    // Real-time rule: the run must fit between the seed reveal and now, with a fixed allowance for
    // loading, the start countdown and the network. Slow-motion or offline search does not fit.
    const elapsed = (now() - run.startedAt) / 1000;
    const played = result.ticks / TICK_RATE;
    if (elapsed > played + graceSeconds) fail('RUN_TOO_SLOW', 409, 'the run took longer than real time allows');
    if (played > elapsed + 2) fail('RUN_TOO_FAST', 409);
    const head = await chain.head();
    if (head.timestamp >= epochEnd(run.epoch)) fail('WEEK_CLOSED', 409);
    const s = scoreOf(result.state);
    const score = {
      wallet: run.wallet, sessionId: sessionIdOf(entryId), epoch: String(run.epoch), distanceMeters: String(s.distanceM), royal: run.royal,
      seedCommitment: run.seedCommitment, rulesHash, replayHash: keccakText(inputs),
      expiry: String(Math.min(epochEnd(run.epoch), Math.max(head.timestamp, Math.floor(now() / 1000)) + 6 * 3600)),
    };
    const digest = scoreDigest(domain, score);
    const signatures = [await keys.score.signDigest(digest), await keys.replay.signDigest(digest)];
    Object.assign(run, { submitted: true, submittedAt: now(), distanceMeters: s.distanceM, ticks: result.ticks, royalUsed: s.royalUsed,
      inputs, score, signatures, calldata: calldata.submitScore(score, signatures[0], signatures[1]) });
    store.save();
    log('run-verified', { entryId, meters: s.distanceM });
    if (keys.relay) await relay(run);
    return publicResult(run);
  }
  async function relay(run) {
    try {
      run.txHash = await chain.send(keys.relay, run.calldata);
      run.relayError = null;
    } catch (error) {
      run.relayError = 'RELAY_FAILED';
      log('relay-failed', { entryId: run.entryId, message: String(error?.message ?? error).slice(0, 200) });
    }
    store.save();
  }

  // ------------------------------------------------------------------ practice ranking (replay-verified, no rewards)
  function practiceSubmit({ seed, inputs, name }) {
    if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32) fail('INVALID_SEED');
    name = typeof name === 'string' ? name.trim() : '';
    if (!/^[A-Za-z0-9 _.-]{2,16}$/.test(name)) fail('INVALID_NAME');
    let masks;
    try { masks = decodeInputs(inputs, MAX_PRACTICE_TICKS); } catch { fail('INVALID_REPLAY'); }
    const result = replay(seed, false, masks);
    if (result.trailingInputs !== 0 || result.state.alive) fail('RUN_NOT_FINISHED');
    const meters = scoreOf(result.state).distanceM;
    const id = keccakText(seed + '|' + inputs).slice(0, 18);
    const board = db.practice;
    if (board.some((r) => r.id === id)) return { rank: board.findIndex((r) => r.id === id) + 1, meters };
    const row = { id, name, meters, ticks: result.ticks, at: now() };
    board.push(row);
    board.sort((a, b) => b.meters - a.meters || a.at - b.at);
    board.length = Math.min(board.length, PRACTICE_BOARD_SIZE);
    store.save();
    const rank = board.indexOf(row) + 1;
    return { rank, meters };
  }
  const practiceBoard = () => db.practice.map(({ name, meters, ticks, at }, i) => ({ rank: i + 1, name, meters, ticks, at }));

  // ------------------------------------------------------------------ indexer (read model from contract events)
  function apply(ev) {
    const ix = db.index;
    const week = (epoch) => (ix.weeks[epoch] ??= { epoch, entries: 0 });
    const add = (a, b) => (BigInt(a) + BigInt(b)).toString();
    switch (ev.name) {
      case 'AdmissionConsumed':
        if (ev.action === ACTION.ENTRY && db.quotes[ev.seedCommitment]) db.quotes[ev.seedCommitment].entryId = ev.entryId;
        break;
      case 'EntryPurchased':
        ix.entries[ev.entryId] = { entryId: ev.entryId, wallet: ev.wallet, epoch: ev.epoch, royal: ev.royal, block: ev.block, tx: ev.tx };
        week(ev.epoch).entries++;
        break;
      case 'SkinPurchased': ix.skins.push({ wallet: ev.wallet, sku: ev.sku, block: ev.block, tx: ev.tx }); break;
      case 'RoyalPurchased': ix.royals.push({ wallet: ev.wallet, epoch: ev.epoch, block: ev.block, tx: ev.tx }); break;
      case 'Distributed':
        ix.totals.jackpot = add(ix.totals.jackpot, ev.jackpot);
        ix.totals.sunk = add(ix.totals.sunk, ev.sunk);
        ix.totals.developer = add(ix.totals.developer, ev.developer);
        break;
      case 'ScoreRecorded':
        ix.scores[ev.entryId] = { entryId: ev.entryId, wallet: ev.wallet, epoch: ev.epoch, meters: ev.meters, block: ev.block, tx: ev.tx };
        break;
      case 'WeekSettled':
        Object.assign(week(ev.epoch), { settled: true, winner: ev.winner, winnerEntryId: ev.winnerEntryId, amount: ev.amount,
          meters: ix.scores[ev.winnerEntryId]?.meters ?? null, tx: ev.tx, block: ev.block });
        break;
      case 'JackpotRolledOver':
        Object.assign(week(ev.epoch), { settled: true, rolledOver: true, amount: ev.amount, tx: ev.tx, block: ev.block });
        break;
      case 'PayoutDeferred': ix.payouts.push({ kind: 'deferred', epoch: ev.epoch, wallet: ev.winner, amount: ev.amount, tx: ev.tx }); break;
      case 'PayoutClaimed': ix.payouts.push({ kind: 'claimed', wallet: ev.winner, amount: ev.amount, tx: ev.tx }); break;
      default: break;
    }
  }
  /** Read new contract events up to a few blocks behind the tip. Safe to call repeatedly. */
  async function sync() {
    const head = await chain.head();
    const target = head.number - reorgDepth;
    let changed = false;
    while (db.index.cursor < target) {
      const from = db.index.cursor + 1, to = Math.min(target, from + logChunk - 1);
      const logs = await chain.logs(from, to);
      logs.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex ?? 0) - BigInt(b.logIndex ?? 0)));
      for (const l of logs) { const ev = decodeLog(l); if (ev) apply(ev); }
      db.index.cursor = to;
      changed = true;
    }
    lastSync = now();
    if (changed) { pruneQuotes(); store.save(); stateCache = null; }
    return head;
  }
  function pruneQuotes() {
    const cutoff = Math.floor(now() / 1000) - 86_400;
    for (const [c, q] of Object.entries(db.quotes)) if (q.entryId === null && q.expiry < cutoff) delete db.quotes[c];
  }

  /** Permissionless weekly settlement, sent by the relay key as soon as a week has closed. */
  async function keeper() {
    if (!keys.relay || settling) return null;
    settling = true;
    try {
      const head = await chain.head();
      const next = Number(await chain.uint('nextUnsettledEpoch()'));
      if (head.timestamp < epochEnd(next)) return null;
      const hash = await chain.send(keys.relay, calldata.settle());
      log('settle-sent', { epoch: next, hash });
      return hash;
    } catch (error) {
      log('settle-failed', { message: String(error?.message ?? error).slice(0, 200) });
      return null;
    } finally { settling = false; }
  }

  // ------------------------------------------------------------------ public reads
  async function state() {
    if (stateCache && now() - stateCache.at < 4000) return stateCache.value;
    const head = await chain.head();
    const epoch = epochOf(head.timestamp);
    const [week, nextUnsettled, paused] = await Promise.all([chain.week(epoch), chain.uint('nextUnsettledEpoch()'), chain.bool('purchasesPaused()')]);
    // Pots of closed weeks that are not settled yet roll into this week (or are paid out) at settlement.
    let pending = 0n;
    for (let e = Number(nextUnsettled); e < epoch && e > epoch - 8; e++) {
      const w = await chain.week(e);
      if (w.bestEntryId === 0n) pending += w.pot;
    }
    const value = {
      chainId: chain.chainId, arcade: chain.arcade, roles, rulesHash,
      epoch, epochStartsAt: epochStart(epoch) * 1000, epochEndsAt: epochEnd(epoch) * 1000, entryCutoffAt: entryCutoff(epoch) * 1000,
      chainTime: head.timestamp * 1000, serverTime: now(), block: head.number,
      jackpot: (week.pot + pending).toString(), bestMeters: Number(week.bestMeters), bestEntryId: week.bestEntryId.toString(),
      purchasesPaused: paused, needsSettlement: Number(nextUnsettled) < epoch, relay: !!keys.relay,
      indexedBlock: db.index.cursor, indexStale: now() - lastSync > 120_000, totals: db.index.totals,
      prices: { entry: '1', skin: '5', royal: '10' },
    };
    stateCache = { at: now(), value };
    return value;
  }
  function leaderboard(epoch, { limit = 100 } = {}) {
    const rows = Object.values(db.index.scores).filter((s) => s.epoch === epoch)
      .sort((a, b) => b.meters - a.meters || Number(BigInt(a.entryId) - BigInt(b.entryId)));
    return rows.slice(0, limit).map((s, i) => ({
      rank: i + 1, entryId: s.entryId, wallet: s.wallet, meters: s.meters, royal: db.index.entries[s.entryId]?.royal === true,
      skin: db.runs[s.entryId]?.skin ?? 0, tx: s.tx,
    }));
  }
  function history() {
    return Object.values(db.index.weeks).filter((w) => w.settled).sort((a, b) => b.epoch - a.epoch).slice(0, 104).map((w) => ({
      epoch: w.epoch, endedAt: epochEnd(w.epoch) * 1000, entries: w.entries, rolledOver: w.rolledOver === true,
      winner: w.winner ?? null, winnerEntryId: w.winnerEntryId ?? null, meters: w.meters ?? null, amount: w.amount ?? '0', tx: w.tx ?? null,
      royal: w.winnerEntryId ? db.index.entries[w.winnerEntryId]?.royal === true : false,
    }));
  }
  function player(wallet, epoch) {
    wallet = address(wallet);
    const ix = db.index;
    const entries = Object.values(ix.entries).filter((e) => e.wallet === wallet).sort((a, b) => Number(BigInt(b.entryId) - BigInt(a.entryId)));
    const scores = entries.map((e) => ix.scores[e.entryId]).filter(Boolean);
    const wins = Object.values(ix.weeks).filter((w) => w.winner === wallet);
    const board = leaderboard(epoch, { limit: 100000 });
    const mine = board.find((r) => r.wallet === wallet);
    return {
      wallet,
      games: entries.length, scoredGames: scores.length,
      bestMeters: scores.reduce((m, s) => Math.max(m, s.meters), 0),
      weekBestMeters: mine?.meters ?? 0, weekRank: mine?.rank ?? null, weekPlayers: board.length,
      wins: wins.map((w) => ({ epoch: w.epoch, amount: w.amount, meters: w.meters, tx: w.tx })),
      totalWon: wins.reduce((sum, w) => sum + BigInt(w.amount), 0n).toString(),
      skinsBought: ix.skins.filter((s) => s.wallet === wallet).map((s) => s.sku),
      royalWeeks: ix.royals.filter((r) => r.wallet === wallet).map((r) => r.epoch),
      spent: ((BigInt(entries.length) + 5n * BigInt(ix.skins.filter((s) => s.wallet === wallet).length) + 10n * BigInt(ix.royals.filter((r) => r.wallet === wallet).length)) * UNIT).toString(),
      // Entries of this week that were bought but not scored: the client offers to play them instead of paying again.
      openEntries: entries.filter((e) => e.epoch === epoch && !ix.scores[e.entryId]).map((e) => {
        const run = db.runs[e.entryId];
        return { entryId: e.entryId, royal: e.royal, state: !run ? 'unplayed' : run.submitted ? (run.txHash ? 'relayed' : 'verified') : 'started' };
      }),
      recent: entries.slice(0, 20).map((e) => ({ entryId: e.entryId, epoch: e.epoch, royal: e.royal, meters: ix.scores[e.entryId]?.meters ?? null, tx: ix.scores[e.entryId]?.tx ?? e.tx })),
    };
  }

  return Object.freeze({ init, quote, start, submit, practiceSubmit, practiceBoard, sync, keeper, state, leaderboard, history, player,
    get roles() { return roles; }, get rulesHash() { return rulesHash; } });
}

// createRun is re-exported so tests and tools can build bot runs with the exact server engine.
export { createRun };
