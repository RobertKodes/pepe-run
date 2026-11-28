// View models for the connected data panels (leaderboard, jackpot, inventory, history, runs, achievements).
// Pure functions over createProjectionClient().read() results: every panel renders an explicit state
// (ok / stale / reorged / unavailable / error / unreachable / not-connected) and never shows a figure
// that did not come from a projection envelope.
import { epochParam } from './projections.mjs';

export const NOT_CONNECTED = 'Not connected';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const DEC = /^[1-9][0-9]{0,15}$/;
const short = (a) => (typeof a === 'string' && ADDR.test(a) ? a.slice(0, 6) + '…' + a.slice(-4) : '—');
const metres = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 129600 ? v : null);
export function fmtImd(wei, unit) {
  try { const u = BigInt(unit); const v = BigInt(wei); if (u <= 0n || v < 0n) return null; return (v / u).toString() + '.' + ((v % u) * 100n / u).toString().padStart(2, '0') + ' IMD'; }
  catch { return null; }
}
const blockOf = (res) => (res.asOf && Number.isSafeInteger(res.asOf.blockNumber) ? ' as of block ' + res.asOf.blockNumber : '');

/** Explicit state line for a read result. `what` names the panel. */
export function stateText(res, what = 'Data') {
  switch (res?.status) {
    case 'ok': return '';
    case 'stale': return 'Stale' + blockOf(res) + ' (' + (res.reason || 'STALE') + '): ' + what.toLowerCase() + ' may be behind the chain.';
    case 'reorged': return 'Chain reorganisation being reconciled: ' + what.toLowerCase() + ' hidden until finality is re-established.';
    case 'not-connected': return NOT_CONNECTED;
    case 'error': return 'Unavailable right now (request refused: ' + (res.reason || 'ERROR') + ').';
    case 'unreachable': return 'Unavailable right now (game API unreachable).';
    default: return 'Unavailable right now' + (res?.reason ? ' (' + res.reason + ')' : '') + '.';
  }
}
const showsData = (res) => res && (res.status === 'ok' || res.status === 'stale') && res.data && typeof res.data === 'object';

/** Compare entry IDs numerically (decimal strings; "9" < "10"). */
export const entryIdCmp = (a, b) => { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; };
/** Contract order: metres descending, ties to the lower entry ID. */
export const rankCmp = (a, b) => (b.distanceMeters - a.distanceMeters) || entryIdCmp(a.entryId, b.entryId);

/** Verified-only leaderboard row: paid, finalized, score receipt recorded, well-formed. Anything else is dropped. */
export function verifiedRow(r) {
  if (!r || typeof r !== 'object') return null;
  const id = typeof r.entryId === 'string' ? r.entryId : Number.isSafeInteger(r.entryId) && r.entryId > 0 ? String(r.entryId) : null;
  if (!id || !DEC.test(id) || BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  if (r.finality !== 'finalized' || (r.mode !== undefined && r.mode !== 'paid') || (r.scoreReceiptState !== undefined && r.scoreReceiptState !== 'recorded')) return null;
  const m = metres(r.distanceMeters); if (m === null || !ADDR.test(r.wallet)) return null;
  return Object.freeze({ entryId: id, wallet: r.wallet, distanceMeters: m, royal: r.royal === true, finality: 'finalized' });
}
export const rowText = (r) => `#${r.entryId} ${short(r.wallet)} · ${r.distanceMeters} m${r.royal ? ' · Royal' : ''} · ${r.finality}`;

/** Merge leaderboard pages in contract order, deduplicated by entry ID. */
export function mergeRows(prev, page) {
  const by = new Map(prev.map((r) => [r.entryId, r]));
  for (const r of page) by.set(r.entryId, r);
  return [...by.values()].sort(rankCmp);
}
function cursorOf(next) {
  if (!next || typeof next !== 'object') return null;
  const m = metres(next.distanceMeters), id = typeof next.entryId === 'string' && DEC.test(next.entryId) ? next.entryId : null;
  return m === null || !id ? null : Object.freeze({ distanceMeters: m, entryId: id });
}

/**
 * Verified weekly leaderboard pager. Epoch is serialized with epochParam (decimal string), pages follow the API's
 * `next` cursor bound to the first page's `snapshot`; a moved snapshot (CURSOR_STALE) resets to the first page.
 */
export function createLeaderboard(proj, { limit = 10 } = {}) {
  let st = { epoch: null, rows: [], next: null, snapshot: null, res: null, dropped: 0 };
  async function page(epoch, after) {
    const body = { epoch: epochParam(epoch), finality: 'finalized', limit };
    if (after) { body.after = after; if (st.snapshot) body.snapshot = st.snapshot; }
    const res = await proj.read('leaderboard', body);
    const raw = showsData(res) && Array.isArray(res.data.items) ? res.data.items : [];
    const rows = raw.map(verifiedRow).filter(Boolean);
    return { res, rows, dropped: raw.length - rows.length, next: showsData(res) ? cursorOf(res.data.next) : null };
  }
  return {
    async load(epoch) {
      const p = await page(epoch, null);
      st = { epoch: epochParam(epoch), rows: mergeRows([], p.rows), next: p.next, snapshot: p.res.snapshot || null, res: p.res, dropped: p.dropped };
      return this.view();
    },
    async more() {
      if (!st.next || st.epoch === null) return this.view();
      const p = await page(st.epoch, st.next);
      if (p.res.status === 'stale' && p.res.reason === 'CURSOR_STALE') { await this.load(st.epoch); st.restarted = true; return this.view(); }
      if (!showsData(p.res)) { st = { ...st, res: p.res, next: null }; return this.view(); }
      st = { ...st, rows: mergeRows(st.rows, p.rows), next: p.next, res: p.res.status === 'stale' ? p.res : st.res, dropped: st.dropped + p.dropped };
      return this.view();
    },
    view() {
      const res = st.res || { status: 'not-connected' };
      const rows = showsData(res) ? st.rows : [];
      const empty = res.status === 'ok' && !rows.length ? 'No finalized entries yet.' : stateText(res, 'Ranking');
      return Object.freeze({ state: res.status, rows, lines: rows.map(rowText), text: (st.restarted ? 'Ranking changed while paging; reloaded from the top. ' : '') + empty,
        hasMore: !!st.next && showsData(res), dropped: st.dropped, epoch: st.epoch });
    },
  };
}

/** Jackpot line from the `jackpot` projection. */
export function jackpotView(res) {
  if (!showsData(res)) return Object.freeze({ state: res?.status || 'not-connected', text: 'Jackpot: ' + (res?.status === 'not-connected' || !res ? NOT_CONNECTED : 'unavailable — ' + stateText(res, 'Jackpot')) });
  const w = res.data.currentWeek || {}, pot = fmtImd(w.pot, res.data.tokenUnit);
  if (pot === null) return Object.freeze({ state: 'unavailable', text: 'Jackpot: unavailable — malformed pot.' });
  const phase = typeof w.phase === 'string' ? ' · week ' + w.phase.replace(/[^a-z-]/g, '') : '';
  const stale = res.status === 'stale' ? ' — ' + stateText(res, 'Jackpot') : '';
  return Object.freeze({ state: res.status, text: 'Pot: ' + pot + phase + stale });
}

/** Indexed inventory (display only; Equip rights still come from the finalized on-chain read). */
export function inventoryView(res) {
  if (!showsData(res)) return Object.freeze({ state: res?.status || 'not-connected', skins: [], royal: false, text: 'Indexed inventory: ' + stateText(res || { status: 'not-connected' }, 'Inventory') });
  const skins = (Array.isArray(res.data.skins) ? res.data.skins : []).filter((s) => Number.isInteger(s) && s >= 1 && s <= 20);
  const royal = res.data.royal?.active === true;
  const t = 'Indexed inventory: ' + skins.length + ' permanent skin' + (skins.length === 1 ? '' : 's') + ' · ' + (royal ? 'Royal active (expires at the weekly close)' : 'no Royal this week');
  return Object.freeze({ state: res.status, skins, royal, text: t + (res.status === 'stale' ? ' — ' + stateText(res, 'Inventory') : '') });
}

/** Weekly settlement history / Hall of Fame rows (won or rolled over). */
export function historyView(res, unit) {
  const items = showsData(res) && Array.isArray(res.data.items) ? res.data.items.slice(0, 50) : [];
  const lines = [];
  for (const r of items) {
    if (!r || typeof r !== 'object' || !(Number.isSafeInteger(r.epoch) || /^\d{1,8}$/.test(String(r.epoch)))) continue;
    const amt = r.amount !== undefined && unit !== undefined ? fmtImd(r.amount, unit) : null;
    if (r.kind === 'rolled') lines.push(`Week ${r.epoch} · no verified score · ${amt ? amt + ' ' : ''}rolled over${r.toEpoch !== undefined ? ' to week ' + String(r.toEpoch).replace(/\D/g, '') : ''}`);
    else lines.push(`Week ${r.epoch} · ${short(r.winner || r.wallet)} · ${metres(r.distanceMeters) ?? '—'} m${r.winnerEntryId ? ' · entry #' + String(r.winnerEntryId).replace(/\D/g, '') : ''}${amt ? ' · won ' + amt : ''}`);
  }
  const text = res?.status === 'ok' ? (lines.length ? '' : 'No settled weeks yet.') : stateText(res || { status: 'not-connected' }, 'History');
  return Object.freeze({ state: res?.status || 'not-connected', lines, text });
}

/** The connected wallet's paid entries (`entries` projection). */
export function runsView(res) {
  const items = showsData(res) && Array.isArray(res.data.items) ? res.data.items.slice(0, 50) : [];
  const lines = items.filter((r) => r && typeof r.entryId === 'string' && DEC.test(r.entryId)).map((r) => {
    const score = r.scoreStatus === 'finalized' ? 'verified score ' + (metres(r.distanceMeters) ?? '—') + ' m (finalized)'
      : r.scoreStatus === 'pending' ? 'runtime result ' + (metres(r.distanceMeters) ?? '—') + ' m, awaiting verification' : 'no score';
    return `Entry #${r.entryId} · week ${String(r.epoch).replace(/\D/g, '')}${r.royal === true ? ' · Royal' : ''} · ${score}`;
  });
  const text = res?.status === 'ok' ? (lines.length ? '' : 'No paid entries for this wallet.') : stateText(res || { status: 'not-connected' }, 'Run history');
  return Object.freeze({ state: res?.status || 'not-connected', lines, text });
}

/**
 * Achievements: practice awards (local to this browser, unverified, no reward) are listed separately from paid
 * awards (projection evidence, verified or pending). A practice unlock never marks a paid achievement.
 */
export function achievementsView(rules, practiceUnlocked, res) {
  const got = new Set(practiceUnlocked || []);
  const practice = rules.map((a) => Object.freeze({ id: a.id, unlocked: got.has(a.id),
    text: (got.has(a.id) ? '★ ' : '☆ ') + a.name + ' — ' + a.description + ' · Practice (local, unverified, no reward)' }));
  const items = showsData(res) && Array.isArray(res.data.items) ? res.data.items : [];
  const byId = new Map(items.filter((i) => i && typeof i.id === 'string').map((i) => [i.id, i]));
  const paid = showsData(res) ? rules.map((a) => {
    const i = byId.get(a.id); const unlocked = i?.unlocked === true;
    const ev = !i ? 'no evidence' : i.evidenceStatus === 'verified' ? (i.finality === 'finalized' ? 'verified, finalized' : 'verified, pending finality') : 'evidence unavailable';
    return Object.freeze({ id: a.id, unlocked, text: (unlocked ? '★ ' : '☆ ') + a.name + ' · Paid (' + ev + ')' + (unlocked && i.entryId ? ' · entry #' + String(i.entryId).replace(/\D/g, '') : '') });
  }) : [];
  const text = res?.status === 'ok' ? 'Paid achievements from verified runs; reward: none.' : stateText(res || { status: 'not-connected' }, 'Paid achievements');
  return Object.freeze({ state: res?.status || 'not-connected', practice, paid, text });
}
