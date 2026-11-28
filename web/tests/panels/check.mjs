// PEPE RUN connected data panels + swap UI check. Run from the repository root: node web/tests/panels/check.mjs
// Offline. The projection routes are the real services/projections/api.mjs handler (validation, envelope, errors), fed
// by scripted projection read models and, for the epoch contract, by the real SQLite Projections over the FakeChain
// indexer fixture. The swap panel drives the real web/js/swap client through the real createWalletSession against a
// scripted chain-1 EIP-1193 provider with the recorded runtime code. These are fixtures: no live wallet, no
// mainnet fork, no Sepolia transaction is exercised here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createProjectionApi } from '../../../services/projections/api.mjs';
import * as P from '../../js/app/panels.mjs';
import { createProjectionClient, epochParam, envelopeOf } from '../../js/app/projections.mjs';
import { countdown } from '../../js/app/week.mjs';
import * as SW from '../../js/swap/index.mjs';
import { selector } from '../../js/chain/abi.mjs';
import { EVENT } from '../../js/swap/encode.mjs';
import { PracticeRecords, PracticeAchievements } from '../../js/storage.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = path.resolve(WEB, '..');
const read = (p) => readFileSync(path.join(WEB, p), 'utf8');
const CODE = JSON.parse(read('js/swap/test/fixtures/code.json'));
let pass = 0, fail = 0;
const untested = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log('ok   ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n     ')); }
}
const ORIGIN = 'https://peperun.panels.test';
const W = (v) => (BigInt.asUintN(256, BigInt(v))).toString(16).padStart(64, '0');
const HASH = (n) => '0x' + W(n);
const UNIT = 10n ** 18n;
const NOW = Date.UTC(2026, 10, 28, 12);
const EPOCH = countdown(Math.floor(NOW / 1000)).epoch;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const ALICE = addr(0xa11ce), BOB = addr(0xb0b);
const flush = (ms = 15) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- scripted projection read models (real envelope shape)
const env = { status: {}, token: '100:' + HASH(100) + ':1:1', calls: [] };
const modeOf = (op) => env.status[op] || env.status.all || 'ok';
function envelope(op, data, snapshot) {
  const m = modeOf(op);
  if (m === 'throw') throw Object.assign(new Error('x'), { code: 'INVALID_ARGUMENT' });
  if (m === 'reorg') return { status: 'unavailable', reason: 'REORG_RECONCILIATION', asOf: null, data: null };
  if (m === 'unavailable') return { status: 'unavailable', reason: 'INDEXER_UNAVAILABLE', asOf: null, data: null };
  const asOf = { blockNumber: 100, blockHash: HASH(100), observedAt: NOW, finalizedHead: { number: 100, hash: HASH(100), timestamp: Math.floor(NOW / 1000) } };
  if (snapshot !== undefined && snapshot !== env.token) return { status: 'stale', reason: 'CURSOR_STALE', asOf, snapshot: env.token, data: null };
  return { version: 1, status: m === 'stale' ? 'stale' : 'ok', reason: m === 'stale' ? 'PROJECTION_BEHIND' : null, asOf, snapshot: env.token,
    chainId: 1, ledger: addr(0xa4c), token: SW.IMD, tokenUnit: UNIT.toString(), data: typeof data === 'function' ? data() : data };
}
const row = (entryId, distanceMeters, wallet = ALICE, extra = {}) => ({ entryId, wallet, epoch: String(EPOCH), distanceMeters, royal: false, label: 'Paid', mode: 'paid',
  finality: 'finalized', replayHash: HASH(7), scoreReceiptState: 'recorded', scoreReceiptDeadline: 1, txHash: HASH(8), blockHash: HASH(9), blockNumber: 99, logIndex: 0, ...extra });
// API order is metres desc, entry id asc (numeric): 9 < 10 < 11 on the 418 m tie.
let BOARD = [row('3', 500, ALICE, { royal: true, label: 'Paid · Royal' }), row('9', 418, BOB), row('10', 418), row('11', 418, BOB), row('2', 300)];
const projections = {
  leaderboard(epoch, body) {
    env.calls.push({ op: 'leaderboard', epoch, body });
    const n = body.limit ?? 50;
    let rows = BOARD;
    if (body.after) rows = rows.filter((r) => r.distanceMeters < body.after.distanceMeters || (r.distanceMeters === body.after.distanceMeters && BigInt(r.entryId) > BigInt(body.after.entryId)));
    return envelope('leaderboard', () => {
      const page = rows.slice(0, n), last = page.at(-1);
      // a buggy/malicious projection row that is not a verified, recorded score: the UI must drop it
      const junk = env.junk ? [row('12', 999, BOB, { finality: 'pending', scoreReceiptState: 'open' }), { ...row('13', 999), mode: 'practice' }] : [];
      return { epoch, mode: 'paid', finality: 'finalized', order: 'metres-desc-entry-id-asc', items: [...junk, ...page],
        next: rows.length > n ? { distanceMeters: last.distanceMeters, entryId: last.entryId } : null };
    }, body.snapshot);
  },
  week: (epoch) => envelope('week', { epoch }),
  jackpot: () => envelope('jackpot', { currentWeek: { epoch: String(EPOCH), pot: (42n * UNIT + UNIT / 2n).toString(), phase: 'open' }, tokenUnit: UNIT.toString(),
    sink: '0x000000000000000000000000000000000000dEaD', sinkDisclosure: 'x' }),
  hallOfFame: () => envelope('hallOfFame', { items: [{ epoch: EPOCH - 1, kind: 'won', amount: (7n * UNIT).toString(), winnerEntryId: '1', winner: BOB, distanceMeters: 777, royal: false, mode: 'paid', finality: 'finalized', label: 'Paid' }], next: null }),
  history: () => envelope('history', { items: [
    { epoch: EPOCH - 1, kind: 'won', amount: (7n * UNIT).toString(), winnerEntryId: '1', winner: BOB, distanceMeters: 777, royal: false, mode: 'paid', finality: 'finalized', label: 'Paid' },
    { epoch: EPOCH - 2, kind: 'rolled', amount: (3n * UNIT).toString(), winnerEntryId: null, winner: null, distanceMeters: null, toEpoch: EPOCH - 1, mode: 'paid', finality: 'finalized', label: 'Rollover · no verified score' }], next: null }),
  profile: (wallet) => envelope('profile', { wallet }),
  inventory: (wallet) => envelope('inventory', { wallet, mode: 'paid', finality: 'finalized', skins: [0, 4, 17], permanentSkins: [], skinMask: String((1n << 4n) | (1n << 17n)),
    royal: { sku: 21, active: true, epoch: String(EPOCH), expiresAt: 1, extraLivesPerRun: 1, label: 'Royal · expires weekly', purchase: null } }),
  achievements: (wallet) => envelope('achievements', { wallet, mode: 'paid', version: 1, reward: 'none', evidenceSourceConfigured: true,
    items: [{ id: 'first-finish', unlocked: true, evidenceStatus: 'verified', finality: 'finalized', entryId: '3', royal: true }, { id: 'metres-100', unlocked: true, evidenceStatus: 'verified', finality: 'pending', entryId: '3' }],
    practice: { localOnly: true, label: 'Practice · local to this browser' } }),
  entriesByWallet: (wallet) => envelope('entries', { items: [
    { entryId: '3', wallet, epoch: String(EPOCH), royal: true, mode: 'paid', scoreStatus: 'finalized', distanceMeters: 500 },
    { entryId: '14', wallet, epoch: String(EPOCH), royal: false, mode: 'paid', scoreStatus: 'pending', distanceMeters: 120 },
    { entryId: '15', wallet, epoch: String(EPOCH), royal: false, mode: 'paid', scoreStatus: 'unavailable', distanceMeters: null }], next: null }),
  entry: () => envelope('entry', null),
};
const projectionApi = createProjectionApi({ allowedOrigins: [ORIGIN], projections });

// ---------------------------------------------------------------- browser fetch -> mounted routes (no body rewriting)
let POLICY_DOC = null; let ELIGIBLE = true; const fetchLog = [];
async function browserFetch(url, init = {}) {
  const u = new URL(String(url), ORIGIN + '/web/');
  fetchLog.push({ path: u.pathname, body: init.body });
  if (u.origin !== ORIGIN) throw new TypeError('blocked origin ' + u.origin);
  if (u.pathname.startsWith('/v1/projections/')) {
    const body = init.body ?? '';
    const reply = await projectionApi.handle({ method: init.method || 'GET', path: u.pathname, clientId: 'panels-check',
      headers: { ...init.headers, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-length': String(Buffer.byteLength(body)) }, body });
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  }
  if (u.pathname === '/web/swap-policy.json') return POLICY_DOC === null ? new Response('{}', { status: 404 }) : Response.json(POLICY_DOC);
  if (u.pathname === '/v1/swap/eligibility') { const b = JSON.parse(init.body); assert.equal(init.credentials, 'omit'); return Response.json({ eligible: ELIGIBLE && /^0x[0-9a-f]{40}$/.test(b.wallet) }); }
  throw new TypeError('offline: ' + u.pathname);
}

// ---------------------------------------------------------------- scripted chain-1 EIP-1193 provider (swap RPC)
function makeProvider() {
  const ch = { head: 26515065n, chainId: '0x1', accounts: [addr(0x3333)], sent: [], calls: [], receipt: null, callFails: false, quoteIn: 9929962338091322n, handlers: {} };
  ch.provider = {
    on(ev, fn) { (ch.handlers[ev] ||= []).push(fn); }, removeListener() {},
    async request({ method, params: p }) {
      ch.calls.push(method);
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return ch.accounts;
        case 'eth_chainId': return ch.chainId;
        case 'eth_getCode': return CODE.code[p[0]] ?? '0x';
        case 'eth_getBlockByNumber': return { number: '0x' + ch.head.toString(16), hash: HASH(ch.head), timestamp: '0x' + (1795880000n + ch.head - 26515065n).toString(16) };
        case 'eth_call': {
          const { to, data } = p[0];
          if (to === SW.CONTRACTS.router.address) { if (ch.callFails) throw Object.assign(new Error('revert'), { code: -32000 }); return '0x'; }
          if (data.startsWith(selector('getSlot0(bytes32)'))) return '0x' + W(2530181142957887221744140864892n) + W(69277) + W(4097000) + W(10000);
          if (data.startsWith(selector('getLiquidity(bytes32)'))) return '0x' + W(12114328913631941956327n);
          if (to === SW.CONTRACTS.quoter.address) return '0x' + W(ch.quoteIn) + W(120000);
          throw new Error('unexpected call ' + to);
        }
        case 'eth_estimateGas': return '0x202c1';
        case 'eth_gasPrice': return '0x3b9aca00';
        case 'eth_getBalance': return '0xde0b6b3a7640000';
        case 'eth_sendTransaction': ch.sent.push(p[0]); return HASH(0xabc);
        case 'eth_getTransactionReceipt': return ch.receipt;
        default: throw Object.assign(new Error('unsupported ' + method), { code: 4200 });
      }
    },
  };
  ch.emit = (ev, v) => { for (const f of ch.handlers[ev] || []) f(v); };
  return ch;
}
function receiptFor(q, { amountOut = q.amountOut, paid = q.amountIn } = {}) {
  const pm = SW.CONTRACTS.poolManager.address.toLowerCase();
  const swap = { address: pm, topics: [EVENT.Swap, SW.POOL_ID, '0x' + W(BigInt(SW.CONTRACTS.router.address))], data: '0x' + W(-paid) + W(amountOut) + W(1n) + W(1n) + W(-1n) + W(10000) };
  const xfer = { address: SW.IMD.toLowerCase(), topics: [EVENT.Transfer, '0x' + W(BigInt(pm)), '0x' + W(BigInt(q.recipient))], data: '0x' + W(amountOut) };
  return { status: '0x1', transactionHash: HASH(0xabc), blockHash: HASH(5), blockNumber: '0x' + (q.block.number + 1n).toString(16), from: q.account, to: SW.CONTRACTS.router.address.toLowerCase(), logs: [swap, xfer] };
}
const validPolicy = () => ({ schema: 'peperun-swap-policy/1', chainId: 1, enabled: true, approvalRef: 'panels-check-fixture-only',
  eligibility: { endpoint: '/v1/swap/eligibility' }, route: { ...SW.ROUTE_BINDING }, limits: { maxSlippageBps: 300, maxDeadlineS: 900 } });

// ---------------------------------------------------------------- minimal DOM (same approach as web/tests/app/check.mjs, plus inputs)
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.id = attrs.id || ''; this.children = []; this.listeners = {};
    this.dataset = {}; if ('data-paid' in attrs) this.dataset.paid = ''; this.hidden = 'hidden' in attrs; this.disabled = 'disabled' in attrs;
    this.textContent = ''; this.className = attrs.class || ''; this.type = attrs.type || ''; if (tag === 'input') this.value = attrs.value || '';
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  replaceChildren(...c) { this.children = c; }
  append(...c) { this.children.push(...c); }
  focus() {}
  async click() { for (const f of this.listeners.click || []) await f({ preventDefault() {} }); }
}
function makeDoc(src) {
  const all = []; const byId = new Map(); const metas = [];
  for (const m of src.matchAll(/<(button|p|ul|ol|div|span|section|meta|canvas|dd|pre|li|input|label)\b([^>]*)>/g)) {
    const attrs = {}; for (const a of m[2].matchAll(/([a-zA-Z-:]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const el = new El(m[1], attrs); all.push(el); if (attrs.id) byId.set(attrs.id, el); if (m[1] === 'meta') metas.push(el);
  }
  const walk = function* (els) { for (const e of els) { yield e; yield* walk(e.children); } };
  return { all, getElementById: (id) => byId.get(id) || null, createElement: (tag) => new El(tag),
    querySelector: (q) => { const n = q.match(/meta\[name="([^"]+)"\]/); return n ? metas.find((m) => m.attrs.name === n[1]) || null : null; },
    querySelectorAll: (q) => (q === '[data-paid]' ? [...walk(all)].filter((e) => e.dataset.paid !== undefined) : []) };
}
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const HTML = read('index.html');
async function mount({ api = true, policy = false, clock } = {}) {
  const { mountApp } = await import('../../js/app/ui.mjs');
  let html = HTML;
  if (api) html = html.replace('name="peperun-api" content=""', `name="peperun-api" content="${ORIGIN}/"`);
  if (policy) html = html.replace('name="peperun-swap-policy" content=""', 'name="peperun-swap-policy" content="swap-policy.json"');
  const doc = makeDoc(html);
  const ch = makeProvider();
  const win = new EventTarget(); win.location = { origin: ORIGIN }; win.confirms = []; win.answer = true;
  win.confirm = (msg) => { win.confirms.push(msg); return win.answer; };
  win.addEventListener('eip6963:requestProvider', () => win.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), {
    detail: { info: { uuid: '1b4d8f2e-3c5a-4b6d-8e7f-9a0b1c2d3e4f', name: 'MetaMask', icon: 'data:image/png;base64,iVBORw0KGgo=', rdns: 'io.metamask' }, provider: ch.provider } })));
  const achievements = new PracticeAchievements(mem());
  achievements.record({ mode: 'practice', terminal: true, reason: 'death', distanceMm: 150000, royal: false, royalUsed: false });
  const c = clock || { ms: NOW };
  const app = mountApp({ doc, win, fetch: browserFetch, nav: {}, records: new PracticeRecords(mem()), achievements, session: { skinId: 0 }, now: () => c.ms,
    services: { readiness: async () => ({ paid: false, reasons: [{ code: 'PAID_DISABLED' }] }), inventory: async () => null } });
  await flush(30);
  const $ = (id) => doc.getElementById(id);
  const texts = (id) => $(id).children.map((li) => li.textContent);
  const connect = async () => { await $('wallet-list').children[0].click(); await flush(40); };
  return { app, doc, $, texts, ch, win, connect, clock: c };
}

// ================================================================ projection client / serialization
await t('epoch serialization: decimal string accepted by the real route; a JSON number is refused (400 INVALID_ARGUMENT)', async () => {
  assert.equal(epochParam(EPOCH), String(EPOCH)); assert.equal(epochParam('2970'), '2970');
  for (const bad of [-1, 1.5, '01', '3.0', '1e3', 14_000_001, NaN, null]) assert.throws(() => epochParam(bad), /BAD_EPOCH/);
  const post = (body) => projectionApi.handle({ method: 'POST', path: '/v1/projections/leaderboard', clientId: 'c', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const n = await post({ epoch: EPOCH, finality: 'finalized', limit: 2 });
  assert.equal(n.status, 400); assert.equal(JSON.parse(n.body).error.code, 'INVALID_ARGUMENT');
  const s = await post({ epoch: epochParam(EPOCH), finality: 'finalized', limit: 2 });
  assert.equal(s.status, 200); assert.equal(JSON.parse(s.body).status, 'ok');
  const proj = createProjectionClient({ base: ORIGIN, fetch: browserFetch });
  const lb = P.createLeaderboard(proj, { limit: 2 });
  env.calls.length = 0; const v = await lb.load(EPOCH);
  assert.equal(v.state, 'ok'); assert.equal(typeof env.calls[0].epoch, 'string'); assert.equal(env.calls[0].epoch, String(EPOCH));
  assert.equal(env.calls[0].body.finality, 'finalized');
});

await t('real SQLite Projections over the FakeChain indexer accept the serialized epoch (no transport cast)', async () => {
  const cleanup = [];
  try {
    const { fixture } = await import('../../../services/projections/test/fixture.mjs');
    const f = await fixture({ after: (fn) => cleanup.push(fn) }); await f.sync();
    const api = createProjectionApi({ projections: f.projections, allowedOrigins: [ORIGIN] }); cleanup.push(() => api.close?.());
    const fetch = async (url, init) => { const u = new URL(url); const r = await api.handle({ method: init.method, path: u.pathname, clientId: 'real',
      headers: { ...init.headers, origin: ORIGIN, 'content-length': String(Buffer.byteLength(init.body)) }, body: init.body }); return new Response(r.body, { status: r.status }); };
    const proj = createProjectionClient({ base: ORIGIN, fetch });
    const v = await P.createLeaderboard(proj).load(2970);
    assert.ok(['ok', 'stale'].includes(v.state), 'real leaderboard state ' + v.state + ' ' + v.text);
    assert.deepEqual(v.rows, []); assert.equal(v.text, v.state === 'ok' ? 'No finalized entries yet.' : v.text);
    const raw = await proj.read('leaderboard', { epoch: 2970 });
    assert.equal(raw.status, 'error'); assert.equal(raw.reason, 'INVALID_ARGUMENT');
  } finally { for (const fn of cleanup.reverse()) { try { fn(); } catch { /* closed */ } } }
});

await t('leaderboard: verified-only rows, numeric entry-ID ties, pagination with snapshot, cursor-stale restart', async () => {
  const proj = createProjectionClient({ base: ORIGIN, fetch: browserFetch });
  env.junk = true;
  try {
    const lb = P.createLeaderboard(proj, { limit: 2 });
    let v = await lb.load(EPOCH);
    assert.deepEqual(v.rows.map((r) => r.entryId), ['3', '9']); assert.equal(v.dropped, 2, 'pending/practice rows dropped'); assert.ok(v.hasMore);
    assert.match(v.lines[0], /^#3 0x0000…11ce · 500 m · Royal · finalized$/);
    env.calls.length = 0; v = await lb.more();
    assert.deepEqual(env.calls[0].body.after, { distanceMeters: 418, entryId: '9' }); assert.equal(env.calls[0].body.snapshot, env.token);
    v = await lb.more();
    assert.deepEqual(v.rows.map((r) => r.entryId), ['3', '9', '10', '11', '2'], '9 < 10 < 11 numerically on the tie');
    assert.equal(v.hasMore, false);
    // lexicographic comparison would put "10" before "9"
    assert.deepEqual(P.mergeRows([], [P.verifiedRow(row('10', 418)), P.verifiedRow(row('9', 418))]).map((r) => r.entryId), ['9', '10']);
    const lb2 = P.createLeaderboard(proj, { limit: 2 }); await lb2.load(EPOCH);
    const old = env.token; env.token = '101:' + HASH(101) + ':1:2';
    try { v = await lb2.more(); } finally { env.token = old; }
    assert.match(v.text, /Ranking changed while paging; reloaded from the top/); assert.deepEqual(v.rows.map((r) => r.entryId), ['3', '9']);
  } finally { env.junk = false; }
});

await t('envelope states: ok / stale / reorged / unavailable / error / unreachable / not-connected are distinct', async () => {
  assert.equal(envelopeOf(true, { status: 'stale', reason: 'PROJECTION_BEHIND', asOf: { blockNumber: 5 }, data: {} }).status, 'stale');
  assert.equal(envelopeOf(true, { status: 'unavailable', reason: 'REORG_RECONCILIATION', data: null }).status, 'reorged');
  assert.equal(envelopeOf(true, { status: 'unavailable', reason: 'PROJECTION_CATCHING_UP' }).reason, 'PROJECTION_CATCHING_UP');
  assert.deepEqual(envelopeOf(false, { error: { code: 'RATE_LIMITED' } }).status, 'error');
  assert.equal(envelopeOf(true, { status: 'weird', data: { pot: 1 } }).data, null, 'unknown envelope shows nothing');
  const off = createProjectionClient({ base: ORIGIN, fetch: async () => { throw new TypeError('net'); } });
  assert.equal((await off.read('jackpot')).status, 'unreachable');
  assert.deepEqual(await createProjectionClient({ base: null }).read('jackpot'), { status: 'not-connected', data: null });
  const texts = ['ok', 'stale', 'reorged', 'unavailable', 'error', 'unreachable', 'not-connected'].map((s) => P.stateText({ status: s, reason: 'R', asOf: { blockNumber: 7 } }, 'Ranking'));
  assert.equal(new Set(texts).size, texts.length);
});

// ================================================================ mounted panels
await t('mounted panels (ok): jackpot, verified ranking + load more, hall of fame, history; wallet panels after connect', async () => {
  const m = await mount();
  try {
    assert.equal(m.$('jackpot').textContent, 'Pot: 42.50 IMD · week open');
    assert.deepEqual(m.texts('verified').map((x) => x.split(' ')[0]), ['#3', '#9', '#10', '#11', '#2'].slice(0, 5));
    assert.equal(m.$('verified-empty').textContent, ''); assert.equal(m.$('verified-more').hidden, true);
    assert.match(m.texts('hof')[0], /^Week \d+ · 0x0000…0b0b · 777 m · entry #1 · won 7\.00 IMD$/);
    assert.deepEqual(m.texts('history').map((x) => x.replace(/[Ww]eek \d+/g, 'Week N')), ['Week N · 0x0000…0b0b · 777 m · entry #1 · won 7.00 IMD', 'Week N · no verified score · 3.00 IMD rolled over to Week N']);
    const lb = env.calls.filter((c) => c.op === 'leaderboard'); assert.equal(typeof lb.at(-1).epoch, 'string');
    assert.equal(m.$('inv-indexed').textContent, 'Indexed inventory: Not connected');
    assert.equal(m.$('ach-paid-state').textContent, 'Not connected');
    assert.ok(m.texts('achievements').every((x) => /Practice \(local, unverified, no reward\)$/.test(x)));
    assert.ok(m.texts('achievements').some((x) => x.startsWith('★ ')), 'practice unlock shown');
    await m.connect();
    assert.equal(m.$('inv-indexed').textContent, 'Indexed inventory: 2 permanent skins · Royal active (expires at the weekly close)');
    assert.deepEqual(m.texts('runs').map((x) => x.replace(/week \d+/, 'week N')), ['Entry #3 · week N · Royal · verified score 500 m (finalized)',
      'Entry #14 · week N · runtime result 120 m, awaiting verification', 'Entry #15 · week N · no score']);
    const paid = m.texts('ach-paid');
    assert.equal(paid.length, 5); assert.match(paid[0], /^★ .* · Paid \(verified, finalized\) · entry #3$/); assert.match(paid[1], /Paid \(verified, pending finality\)/);
    assert.ok(paid.slice(2).every((x) => x.startsWith('☆ ')), 'practice unlocks never mark paid achievements');
    assert.equal(m.$('ach-paid-state').textContent, 'Paid achievements from verified runs; reward: none.');
  } finally { m.app.close(); }
  // paginated board on the page
  const m2 = await mount();
  try {
    BOARD = BOARD.concat(Array.from({ length: 12 }, (_, i) => row(String(20 + i), 100 - i)));
    await m2.app.boards();
    assert.equal(m2.texts('verified').length, 10); assert.equal(m2.$('verified-more').hidden, false);
    await m2.$('verified-more').click();
    assert.equal(m2.texts('verified').length, 17); assert.equal(m2.$('verified-more').hidden, true);
  } finally { BOARD = BOARD.slice(0, 5); m2.app.close(); }
});

for (const [mode, re, list] of [
  ['stale', /^Stale as of block 100 \(PROJECTION_BEHIND\)/, true],
  ['reorg', /^Chain reorganisation being reconciled/, false],
  ['unavailable', /^Unavailable right now \(INDEXER_UNAVAILABLE\)\.$/, false],
  ['throw', /^Unavailable right now \(request refused: INVALID_ARGUMENT\)\.$/, false],
]) {
  await t(`mounted panels (${mode}): leaderboard, jackpot, inventory, history, runs and achievements say so explicitly`, async () => {
    env.status = { all: mode };
    const m = await mount();
    try {
      await m.connect();
      assert.match(m.$('verified-empty').textContent, re); assert.equal(m.texts('verified').length > 0, list);
      assert.match(m.$('history-state').textContent, re); assert.equal(m.texts('history').length > 0, list);
      assert.match(m.$('runs-state').textContent, re); assert.match(m.$('ach-paid-state').textContent, re);
      if (list) {
        assert.match(m.$('jackpot').textContent, /^Pot: 42\.50 IMD · week open — Stale as of block 100/);
        assert.match(m.$('inv-indexed').textContent, /^Indexed inventory: 2 permanent skins .* — Stale as of block 100/);
      } else {
        assert.match(m.$('jackpot').textContent, /^Jackpot: unavailable — /); assert.ok(re.test(m.$('jackpot').textContent.replace('Jackpot: unavailable — ', '')));
        assert.ok(re.test(m.$('inv-indexed').textContent.replace('Indexed inventory: ', '')));
        assert.equal(m.texts('ach-paid').length, 0); assert.equal(m.texts('achievements').length, 5, 'practice list stays local');
      }
    } finally { env.status = {}; m.app.close(); }
  });
}

await t('not configured: no projection or policy fetch, every panel says Not connected', async () => {
  fetchLog.length = 0;
  const m = await mount({ api: false });
  try {
    assert.deepEqual(fetchLog, []);
    for (const id of ['verified-empty', 'hof-empty', 'history-state', 'runs-state', 'ach-paid-state']) assert.equal(m.$(id).textContent, 'Not connected', id);
    assert.equal(m.$('jackpot').textContent, 'Jackpot: Not connected');
  } finally { m.app.close(); }
});

// ================================================================ swap panel
await t('swap: no policy (default page) stays unavailable; no quote control, no RPC beyond connect', async () => {
  const m = await mount();
  try {
    assert.match(m.$('swap-policy').textContent, /no published swap policy/);
    assert.equal(m.$('swap-state').textContent, 'Swap: Not connected');
    await m.connect(); await m.app.swap.status();
    assert.match(m.$('swap-state').textContent, /^Swap unavailable: .*no published swap policy/);
    assert.equal(m.$('swap-quote').disabled, true); assert.equal(m.$('swap-exec').disabled, true);
    assert.equal(await m.app.swap.quote(), null);
    assert.ok(!m.ch.calls.includes('eth_call') && !m.ch.calls.includes('eth_sendTransaction'), m.ch.calls.join(','));
    assert.equal(m.$('swap-quote-view').textContent, '');
  } finally { m.app.close(); }
});

await t('swap policy validation: route pin mismatch, unknown/secret keys, bad schema, unreachable, disabled', async () => {
  const v = (d) => SW.validatePolicyDocument(d).reasons[0];
  assert.equal(v({ ...validPolicy(), route: { ...SW.ROUTE_BINDING, router: addr(1) } }), 'SWAP_ROUTE_MISMATCH');
  assert.equal(v({ ...validPolicy(), route: { ...SW.ROUTE_BINDING, poolId: HASH(1) } }), 'SWAP_ROUTE_MISMATCH');
  assert.equal(v({ ...validPolicy(), apiKey: 'x' }), 'SWAP_POLICY_INVALID');
  assert.equal(v({ ...validPolicy(), quote: { amountIn: '1' } }), 'SWAP_POLICY_INVALID', 'no fixed quote accepted');
  assert.equal(v({ ...validPolicy(), schema: 'x' }), 'SWAP_POLICY_INVALID');
  assert.equal(v({ ...validPolicy(), chainId: 11155111 }), 'SWAP_POLICY_INVALID');
  assert.equal(v({ ...validPolicy(), approvalRef: '' }), 'APPROVAL_MISSING');
  assert.equal(v({ ...validPolicy(), eligibility: { endpoint: 'https://evil.example/x' } }), 'ELIGIBILITY_CHECK_MISSING');
  assert.equal(v({ ...validPolicy(), limits: { maxSlippageBps: 900 } }), 'SWAP_POLICY_INVALID', 'limits can only tighten');
  assert.ok(SW.validatePolicyDocument(validPolicy()).ok);
  const noApi = await SW.loadSwapPolicy({ url: 'swap-policy.json', fetch: async () => Response.json(validPolicy()) });
  assert.equal(noApi.status, 'loaded'); assert.equal(noApi.policy.eligibility, undefined);
  assert.deepEqual(SW.evaluatePolicy(noApi.policy).reasons, ['ELIGIBILITY_CHECK_MISSING']);
  assert.equal((await SW.loadSwapPolicy({ url: 'x.json', fetch: async () => { throw new TypeError('net'); } })).reasons[0], 'SWAP_POLICY_UNREACHABLE');
  assert.equal((await SW.loadSwapPolicy({})).status, 'none');
  POLICY_DOC = { ...validPolicy(), enabled: false };
  const m = await mount({ policy: true });
  try { await m.connect(); await m.app.swap.status(); assert.match(m.$('swap-state').textContent, /Swap disabled by operator policy/); assert.equal(m.$('swap-quote').disabled, true); }
  finally { m.app.close(); POLICY_DOC = null; }
  POLICY_DOC = { ...validPolicy(), route: { ...SW.ROUTE_BINDING, quoter: addr(2) } };
  const m2 = await mount({ policy: true });
  try { await m2.connect(); await m2.app.swap.status(); assert.match(m2.$('swap-state').textContent, /route does not match the pinned mainnet route/); }
  finally { m2.app.close(); POLICY_DOC = null; }
});

await t('swap with a valid test policy: eligibility, inputs, live quote, refusal, stale quote, simulation failure, confirm, receipt verification', async () => {
  POLICY_DOC = validPolicy();
  const m = await mount({ policy: true });
  const set = (a, e, s = '50', d = '300') => { m.$('swap-amount').value = a; m.$('swap-max-eth').value = e; m.$('swap-slippage').value = s; m.$('swap-deadline').value = d; };
  try {
    assert.match(m.$('swap-policy').textContent, /^Swap policy panels-check-fixture-only · max slippage 300 bps · max deadline 900 s$/);
    await m.connect(); await m.app.swap.status();
    assert.match(m.$('swap-state').textContent, /^Swap ready/); assert.equal(m.$('swap-quote').disabled, false); assert.equal(m.$('swap-exec').disabled, true);
    assert.ok(fetchLog.some((f) => f.path === '/v1/swap/eligibility'));
    // input validation
    set('10', ''); await m.$('swap-quote').click(); assert.match(m.$('swap-step').textContent, /Enter the maximum ETH/);
    set('10', '1', '400'); await m.$('swap-quote').click(); assert.match(m.$('swap-step').textContent, /Slippage outside/, 'policy tightens slippage to 300');
    set('10', '1', '50', '1000'); await m.$('swap-quote').click(); assert.match(m.$('swap-step').textContent, /Deadline outside/);
    set('abc', '1'); await m.$('swap-quote').click(); assert.match(m.$('swap-step').textContent, /valid IMD amount/);
    set('10', '0.000001'); await m.$('swap-quote').click(); assert.match(m.$('swap-step').textContent, /exceeds your ETH cap/);
    assert.equal(m.$('swap-exec').disabled, true);
    // live quote
    set('10', '1'); await m.$('swap-quote').click();
    let q = m.app.swap.state.quote; assert.ok(q && q.live);
    assert.equal(q.amountOut, 10n * UNIT); assert.equal(q.amountIn, m.ch.quoteIn, 'quote comes from the chain read');
    assert.ok(m.$('swap-quote-view').textContent.startsWith('Live quote at block 26515065: 10 IMD for 0.009929962338091322 ETH (max ' + SW.formatUnits(SW.maxInput(m.ch.quoteIn, 50)) + ' ETH at 50 bps; your cap 1 ETH'), m.$('swap-quote-view').textContent);
    assert.equal(m.$('swap-exec').disabled, false);
    // refusal at the explicit confirmation: nothing sent
    m.win.answer = false; await m.$('swap-exec').click();
    assert.match(m.$('swap-step').textContent, /Cancelled in the wallet or confirmation dialog/); assert.equal(m.ch.sent.length, 0);
    assert.match(m.win.confirms[0], /Receive exactly 10 IMD/); assert.match(m.win.confirms[0], /unused ETH refunded/); assert.match(m.win.confirms[0], /Uniswap v4/);
    // stale quote (TTL) refused before simulation
    m.clock.ms += 31_000; m.app.swap.render(); // the page's 1 s timer does this in a browser assert.match(m.$('swap-quote-view').textContent, /^Stale quote/); assert.equal(m.$('swap-exec').disabled, true);
    assert.equal(await m.app.swap.execute(), null); assert.match(m.$('swap-step').textContent, /Quote is stale/); assert.equal(m.ch.sent.length, 0);
    // stale by blocks
    await m.$('swap-quote').click(); m.ch.head += 3n; m.win.answer = true; await m.$('swap-exec').click();
    assert.match(m.$('swap-step').textContent, /Quote is stale/); assert.equal(m.ch.sent.length, 0);
    // capped simulation fails -> nothing sent, no confirmation asked
    const asked = m.win.confirms.length;
    await m.$('swap-quote').click(); m.ch.callFails = true; await m.$('swap-exec').click(); m.ch.callFails = false;
    assert.match(m.$('swap-step').textContent, /Simulation failed: nothing was sent/); assert.equal(m.ch.sent.length, 0); assert.equal(m.win.confirms.length, asked);
    // receipt that does not show the exact output is refused
    await m.$('swap-quote').click(); q = m.app.swap.state.quote; m.ch.receipt = receiptFor(q, { amountOut: q.amountOut - 1n });
    await m.$('swap-exec').click(); assert.match(m.$('swap-step').textContent, /Receipt does not show the exact IMD output/); assert.equal(m.ch.sent.length, 1);
    // success
    await m.$('swap-quote').click(); q = m.app.swap.state.quote; m.ch.receipt = receiptFor(q, { paid: q.amountIn });
    await m.$('swap-exec').click();
    assert.equal(m.ch.sent.length, 2); const tx = m.ch.sent[1];
    assert.equal(tx.to, SW.CONTRACTS.router.address); assert.equal(BigInt(tx.value), q.maxIn, 'value capped at the slippage maximum');
    SW.verifySwapCalldata(tx.data, q); // throws PLAN_MISMATCH unless the sent calldata is exactly the verified plan
    assert.match(m.$('swap-result').textContent, new RegExp('^Swap verified from receipt in block \\d+: received 10 IMD, paid 0\\.009929962338091322 ETH, refunded ' + SW.formatUnits(q.maxIn - q.amountIn).replace('.', '\\.') + ' ETH'));
    assert.equal(m.app.swap.state.quote, null); assert.equal(m.$('swap-exec').disabled, true);
  } finally { m.app.close(); POLICY_DOC = null; }
});

await t('swap: not-eligible wallet and account/chain change cancel the quote; late execution sends nothing', async () => {
  POLICY_DOC = validPolicy(); ELIGIBLE = false;
  const m = await mount({ policy: true });
  try {
    await m.connect(); await m.app.swap.status();
    assert.match(m.$('swap-state').textContent, /This wallet is not eligible/); assert.equal(m.$('swap-quote').disabled, true);
    ELIGIBLE = true; await m.app.swap.status(); assert.match(m.$('swap-state').textContent, /^Swap ready/);
    m.$('swap-amount').value = '10'; m.$('swap-max-eth').value = '1';
    await m.$('swap-quote').click(); assert.ok(m.app.swap.state.quote);
    const q = m.app.swap.state.quote;
    m.ch.accounts = [addr(0x4444)]; m.ch.emit('accountsChanged', m.ch.accounts); await flush(40);
    assert.equal(m.app.swap.state.quote, null); assert.match(m.$('swap-step').textContent, /^Swap cancelled: Wallet account or network changed/);
    assert.equal(m.$('swap-quote-view').textContent, ''); assert.equal(m.$('swap-exec').disabled, true);
    assert.equal(await m.app.swap.execute(), null); assert.equal(m.ch.sent.length, 0);
    // the old quote object cannot be executed by the client either (wallet generation moved)
    const { createSwapClient } = SW;
    const fresh = createSwapClient({ wallet: { state: () => ({ status: 'connected', account: addr(0x4444), generation: 99 }), assertCurrent: () => { throw Object.assign(new Error(), { code: 'ACCOUNT_CHANGED' }); }, request: m.ch.provider.request }, policy: { enabled: true, approvalRef: 'x-y-z', eligibility: async () => ({ eligible: true }) } });
    await assert.rejects(fresh.execute(q, { confirm: async () => true }), (e) => e.code === 'STALE_QUOTE' || e.code === 'ACCOUNT_CHANGED');
    await m.app.swap.status(); m.$('swap-amount').value = '10'; m.$('swap-max-eth').value = '1'; await m.$('swap-quote').click(); assert.ok(m.app.swap.state.quote);
    m.ch.chainId = '0xaa36a7'; m.ch.emit('chainChanged', '0xaa36a7'); await flush(40);
    assert.equal(m.app.swap.state.quote, null); assert.equal(m.$('swap-state').textContent, 'Swap: Not connected'); assert.equal(m.ch.sent.length, 0);
  } finally { m.app.close(); POLICY_DOC = null; ELIGIBLE = true; }
});

await t('source: no fixed quote/price, no invented approval, mainnet pins unchanged, policy schema documented', () => {
  const src = read('js/app/ui.mjs') + read('js/app/panels.mjs') + read('js/swap/policy.mjs');
  assert.ok(!/sqrtPriceX96\s*[:=]\s*\d|amountIn\s*[:=]\s*\d|approvalRef\s*:\s*'[A-Za-z0-9]/.test(src), 'static quote or approval in source');
  assert.match(read('index.html'), /<meta name="peperun-swap-policy" content="">/, 'no policy ships');
  assert.equal(SW.POOL_ID, '0xb07d640fd9e2eb9dc81b953c8e4fd006bdfeaf276010fb5418eb763ca15abfb3');
  assert.equal(SW.CONTRACTS.router.address, '0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85');
  const readme = read('README.md');
  for (const k of ['peperun-swap-policy/1', 'peperun-swap-policy', 'eligibility', 'route', 'limits', 'REORG_RECONCILIATION', 'epoch']) assert.ok(readme.includes(k), 'README lacks ' + k);
});

for (const f of ['web/tests/app/check.mjs', 'web/tests/session/check.mjs', 'web/js/swap/check.mjs']) {
  await t('prior suite passes: ' + f, () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, f)], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
    assert.equal(r.status, 0, (r.stdout + r.stderr).slice(-1500));
  });
}

untested.push('live wallet extension (MetaMask/Rabby) in a real browser', 'mainnet-fork swap (web/js/swap/check.mjs fork step needs SWAP_FORK_RPC_URL + anvil)',
  'Sepolia transactions', 'production projection deployment and published swap policy/eligibility service');
console.log(`\nuntested here: ${untested.join('; ')}`);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
