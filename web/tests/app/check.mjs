// PEPE RUN browser application check. Run from the repository root: node web/tests/app/check.mjs
// Offline. Verifies: page wiring (every id the app touches exists), explicit allowlisted CSP that matches the
// built paths, truthful copy, tampered-storage rejection, gate logic, the 20-skin catalogue, week calendar,
// and a mounted app on a minimal DOM: free play without configuration, no wallet prompt on load, disabled
// gated controls, wallet prompt only after a click, and no purchase while gates are closed.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(WEB, p), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('ok   ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n     ')); }
}

const html = read('index.html');
const ui = read('js/app/ui.mjs');
const main = read('js/main.mjs');

// ---------------- static page checks ----------------
await t('every element id used by main.mjs and app/ui.mjs exists exactly once in index.html', () => {
  const used = new Set([...(ui + main).matchAll(/\$\('([a-z0-9-]+)'\)/g)].map((m) => m[1]));
  assert.ok(used.size > 40, 'expected many wired ids, got ' + used.size);
  for (const id of used) assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, 'missing/duplicate id ' + id);
});

await t('CSP is explicit, allowlisted, and compatible with every built path', () => {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(m, 'CSP meta missing');
  const dir = Object.fromEntries(m[1].split(';').map((s) => s.trim()).filter(Boolean).map((s) => { const [k, ...v] = s.split(/\s+/); return [k, v]; }));
  assert.deepEqual(dir['default-src'], ["'none'"]);
  for (const k of ['script-src', 'style-src', 'img-src', 'media-src', 'connect-src']) assert.ok(dir[k], k + ' missing');
  assert.deepEqual(dir['script-src'], ["'self'"]);
  assert.deepEqual(dir['style-src'], ["'self'"]);
  assert.deepEqual(dir['object-src'], ["'none'"]);
  assert.deepEqual(dir['base-uri'], ["'none'"]);
  for (const [k, v] of Object.entries(dir)) for (const src of v) {
    assert.ok(!/unsafe|^\*$|^https?:$|^http:/.test(src), `${k} allows ${src}`);
  }
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), 'inline script present');
  assert.ok(!/\sstyle=|\son[a-z]+=/i.test(html), 'inline style/handler attribute present');
  const refs = [...html.matchAll(/(?:src|href)="([^"#]+)"/g)].map((x) => x[1]);
  assert.ok(refs.length >= 5);
  for (const r of refs) {
    assert.ok(!/^[a-z]+:/i.test(r) && !r.startsWith('//'), 'non-self resource ' + r);
    assert.ok(existsSync(path.resolve(WEB, r)), 'referenced file missing: ' + r);
  }
  // engine and app modules resolve from the page the way main.mjs imports them
  for (const f of ['../game/engine.mjs', '../shared/achievements/index.mjs', 'js/chain/index.mjs', 'js/swap/index.mjs', 'js/app/ui.mjs']) assert.ok(existsSync(path.resolve(WEB, f)), f);
});

await t('copy is truthful: no burn / coming-soon text; sink disclosure present', async () => {
  const { DISCLOSURES } = await import('../../js/app/catalog.mjs');
  for (const s of [html, ui, main, read('README.md')]) assert.ok(!/coming soon|\bburn(ed|s)?\b/i.test(s.replace(/`burned`|"burned"|named `burned`/g, '')), 'obsolete copy');
  assert.ok(DISCLOSURES.split.includes('25% leaves circulation; totalSupply unchanged'));
  assert.ok(DISCLOSURES.split.includes('0x83027AD9d0D5374335086c539dADD1db983441B0') && DISCLOSURES.split.includes('0x000000000000000000000000000000000000dEaD'));
  assert.match(DISCLOSURES.royal, /not retroactive/); assert.match(DISCLOSURES.royal, /advantage/); assert.match(DISCLOSURES.royal, /expires/);
  assert.match(DISCLOSURES.settlement, /bots/); assert.match(DISCLOSURES.verification, /signer/); assert.match(DISCLOSURES.verification, /finalized/); assert.match(DISCLOSURES.verification, /deadline/);
});

await t('gated controls are disabled in markup and live status is accessible', () => {
  const paid = [...html.matchAll(/<button[^>]*data-paid[^>]*>/g)].map((m) => m[0]);
  assert.ok(paid.length >= 2);
  for (const b of paid) assert.ok(/\sdisabled[\s>]/.test(b) && /aria-disabled="true"/.test(b), b);
  assert.match(html, /id="app-live"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(read('css/app.css') + read('css/practice.css'), /prefers-reduced-motion: reduce/);
  assert.ok(!/--green-dim: #1d7a0c/.test(read('css/practice.css')), 'low-contrast dim green still used for text');
});

await t('no code path requests wallet accounts at load', () => {
  assert.ok(!/window\.ethereum|globalThis\.ethereum/.test(ui + main));
  assert.ok(!/eth_requestAccounts/.test(ui + main), 'app must only call walletSession.connect() from a click');
});

// ---------------- module checks ----------------
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const S = await import('../../js/storage.mjs');

await t('tampered practice storage is rejected record by record', () => {
  const store = mem();
  const good = { distanceMm: 42000, tick: 600, seed: '123', at: 1700000000000 };
  store.setItem(S.STORAGE_KEY, JSON.stringify({ best: 999999999, plays: -5, runs: [
    good, { distanceMm: 1e12, tick: 1, seed: '1', at: 1 }, { distanceMm: 5.5, tick: 1, seed: '1', at: 1 },
    { distanceMm: 10, tick: 1, seed: '<img>', at: 1 }, { distanceMm: 10, tick: 9e9, seed: '1', at: 1 },
    { distanceMm: 10, tick: 1, seed: '1', at: Date.now() + 1e10 }, null, 'x', { distanceMm: '7', tick: 1, seed: '1', at: 1 }] }));
  const r = new S.PracticeRecords(store);
  assert.equal(r.best, 42000, 'best re-derived from valid runs only');
  assert.deepEqual(r.ranking, [good]);
  assert.equal(r.plays, 1);
  store.setItem(S.STORAGE_KEY, 'x'.repeat(20000));
  assert.equal(new S.PracticeRecords(store).best, 0, 'oversized value ignored');
  store.setItem(S.STORAGE_KEY, '{"runs":{"length":5}}');
  assert.equal(new S.PracticeRecords(store).ranking.length, 0);
});

await t('tampered achievements storage is rejected; practice cannot hold royal-revive', () => {
  const store = mem();
  store.setItem(S.ACHIEVEMENTS_KEY, JSON.stringify({ version: 'peperun-achievements/1', mode: 'practice', localOnly: true, unlocked: ['metres-1000', 'royal-revive'] }));
  assert.deepEqual(new S.PracticeAchievements(store).unlocked, []);
  store.setItem(S.ACHIEVEMENTS_KEY, JSON.stringify({ version: 'peperun-achievements/1', mode: 'paid', localOnly: true, unlocked: ['metres-100'] }));
  assert.deepEqual(new S.PracticeAchievements(store).unlocked, []);
  const a = new S.PracticeAchievements(store);
  assert.deepEqual(a.record({ mode: 'practice', terminal: true, reason: 'death', distanceMm: 150000, royal: false, royalUsed: false }), ['first-finish', 'metres-100']);
  assert.deepEqual(new S.PracticeAchievements(store).unlocked, ['first-finish', 'metres-100']);
});

await t('catalogue: 20 permanent skins at 5 IMD, entry 1, Royal 10, 50/25/25 split; inventory only from chain', async () => {
  const C = await import('../../js/app/catalog.mjs');
  assert.equal(C.PERMANENT_SKINS.length, 20);
  assert.deepEqual(C.PERMANENT_SKINS.map((s) => s.id), Array.from({ length: 20 }, (_, i) => i + 1));
  const chars = JSON.parse(readFileSync(path.resolve(WEB, '../media/characters/characters.json'), 'utf8'));
  for (const s of C.SKINS) assert.equal(chars.skins[s.id].name, s.name);
  assert.ok(C.PERMANENT_SKINS.every((s) => s.priceImd === 5));
  assert.deepEqual(C.PRICES_IMD, { entry: 1, skin: 5, royal: 10 });
  assert.deepEqual({ ...C.SPLIT }, { jackpot: 5000, sink: 2500, developer: 2500 });
  const v = C.ownedView(null); assert.deepEqual([...v.owned], [0]); assert.equal(v.royal, false); assert.equal(v.source, 'not-connected');
  const w = C.ownedView({ skins: [0, 3, 99, -1, 2.5, '4'], royalActive: true }); assert.deepEqual([...w.owned], [0, 3]); assert.equal(w.royal, true);
});

await t('paid gate: closed for every missing piece, open only on paid:true', async () => {
  const { paidGate } = await import('../../js/app/gate.mjs');
  assert.deepEqual([...paidGate({ apiConfigured: false, walletStatus: 'idle' }).reasons], ['API_NOT_CONFIGURED', 'WALLET_NOT_CONNECTED']);
  assert.equal(paidGate({ apiConfigured: true, walletStatus: 'wrong-chain' }).reasons[0], 'WRONG_CHAIN');
  assert.equal(paidGate({ apiConfigured: true, walletStatus: 'connected' }).enabled, false);
  assert.equal(paidGate({ apiConfigured: true, walletStatus: 'connected', readiness: { paid: false, reasons: [{ code: 'DEPLOYMENT_MISSING' }] } }).reasons[0], 'DEPLOYMENT_MISSING');
  assert.equal(paidGate({ apiConfigured: false, walletStatus: 'connected', readiness: { paid: true, reasons: [] } }).enabled, false);
  assert.equal(paidGate({ apiConfigured: true, walletStatus: 'connected', readiness: { paid: true, reasons: [] } }).enabled, true);
});

await t('week calendar matches RunArcade (Sunday 20:00 UTC, entries close 19:30)', async () => {
  const W = await import('../../js/app/week.mjs');
  const sun = Date.UTC(2026, 10, 29, 20, 0, 0) / 1000; // Sunday 29 Nov 2026 20:00 UTC
  assert.equal(new Date(sun * 1000).getUTCDay(), 0);
  const w = W.weekOf(sun); assert.equal(w.start, sun); assert.equal(w.close, sun + 604800); assert.equal(w.cutoff, sun + 604800 - 1800);
  assert.equal(W.weekOf(sun - 1).epoch, w.epoch - 1);
  assert.equal(W.countdown(sun + 604800 - 1800).entriesOpen, false);
  assert.equal(W.formatCountdown(90061), '1d 01:01:01');
});

await t('site config: empty or unsafe values mean not connected', async () => {
  const { readSiteConfig } = await import('../../js/app/config.mjs');
  const doc = (api, dep) => ({ querySelector: (q) => ({ getAttribute: () => (q.includes('peperun-api') ? api : dep) }) });
  assert.equal(readSiteConfig(doc('', '')).apiBase, null);
  assert.equal(readSiteConfig(doc('http://api.example', '')).apiBase, null);
  assert.equal(readSiteConfig(doc('https://u:p@api.example/', '')).apiBase, null);
  assert.equal(readSiteConfig(doc('https://api.example/', '../deployments/chain-1.json')).apiBase, 'https://api.example');
  assert.equal(readSiteConfig(doc('', 'https://evil.example/x.json')).deploymentUrl, null);
  const { createProjectionClient } = await import('../../js/app/projections.mjs');
  let calls = 0; const c = createProjectionClient({ base: null, fetch: () => { calls++; } });
  assert.deepEqual(await c.read('jackpot'), { status: 'not-connected', data: null }); assert.equal(calls, 0);
});

// ---------------- mounted app on a minimal DOM ----------------
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.id = attrs.id || ''; this.children = []; this.listeners = {};
    this.dataset = {}; if ('data-paid' in attrs) this.dataset.paid = ''; this.hidden = 'hidden' in attrs; this.disabled = 'disabled' in attrs;
    this.textContent = ''; this.className = attrs.class || ''; this.type = attrs.type || '';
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
  for (const m of src.matchAll(/<(button|p|ul|ol|div|span|section|meta|canvas|dd|pre|li)\b([^>]*)>/g)) {
    const attrs = {}; for (const a of m[2].matchAll(/([a-zA-Z-:]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const el = new El(m[1], attrs); all.push(el); if (attrs.id) byId.set(attrs.id, el); if (m[1] === 'meta') metas.push(el);
  }
  const walk = function* (els) { for (const e of els) { yield e; yield* walk(e.children); } };
  return {
    all, getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    querySelector: (q) => { const n = q.match(/meta\[name="([^"]+)"\]/); return n ? metas.find((m) => m.attrs.name === n[1]) || null : null; },
    querySelectorAll: (q) => (q === '[data-paid]' ? [...walk(all)].filter((e) => e.dataset.paid !== undefined) : []),
  };
}
const flush = () => new Promise((r) => setTimeout(r, 20));

await t('mounted app: free play without configuration, no wallet prompt, gated controls disabled', async () => {
  const { mountApp, NOT_CONNECTED } = await import('../../js/app/ui.mjs');
  const doc = makeDoc(html);
  const win = new EventTarget(); win.location = { origin: 'https://peperun.imd.site' }; win.confirm = () => true;
  const calls = [];
  const provider = { request: async ({ method }) => { calls.push(method); if (method === 'eth_requestAccounts') return ['0x' + '11'.repeat(20)]; if (method === 'eth_chainId') return '0x1'; throw Object.assign(new Error('x'), { code: 4200 }); }, on() {}, removeListener() {} };
  win.addEventListener('eip6963:requestProvider', () => win.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), {
    detail: { info: { uuid: '1b4d8f2e-3c5a-4b6d-8e7f-9a0b1c2d3e4f', name: 'MetaMask', icon: 'data:image/png;base64,iVBORw0KGgo=', rdns: 'io.metamask' }, provider } })));
  const fetches = []; const fetch = async (u) => { fetches.push(String(u)); throw new Error('offline'); };
  let skin = 0; const session = { get skinId() { return skin; }, set skinId(v) { skin = v; } };
  const records = new S.PracticeRecords(mem()); const achievements = new S.PracticeAchievements(mem());
  const app = mountApp({ doc, win, fetch, nav: {}, records, achievements, session, now: () => Date.UTC(2026, 10, 28, 12) });
  await flush();
  try {
    assert.deepEqual(calls, [], 'wallet was asked something at load: ' + calls.join(','));
    assert.deepEqual(fetches, [], 'network contacted without configuration');
    const $ = (id) => doc.getElementById(id);
    assert.equal($('wallet-list').children.length, 1, 'announced wallet listed');
    assert.ok($('api-status').textContent.includes(NOT_CONNECTED));
    assert.ok($('jackpot').textContent.includes(NOT_CONNECTED));
    assert.equal($('verified-empty').textContent, NOT_CONNECTED);
    assert.equal($('hof-empty').textContent, NOT_CONNECTED);
    assert.ok($('swap-state').textContent.includes(NOT_CONNECTED));
    assert.ok($('disc-split').textContent.includes('25% leaves circulation; totalSupply unchanged'));
    assert.match($('countdown').textContent, /Entries close in/);
    assert.equal($('shop').children.length, 20);
    const gated = doc.querySelectorAll('[data-paid]');
    assert.equal(gated.length, 22, '2 paid buttons + 20 skin buy buttons');
    for (const b of gated) assert.equal(b.disabled, true);
    assert.ok($('paid-reasons').children.length >= 2);
    assert.equal($('achievements').children.length, 5);
    // a click is what prompts the wallet
    await $('wallet-list').children[0].click(); await flush();
    assert.deepEqual(calls.slice(0, 2), ['eth_requestAccounts', 'eth_chainId']);
    assert.match($('wallet-state').textContent, /Connected 0x1111/);
    for (const b of doc.querySelectorAll('[data-paid]')) assert.equal(b.disabled, true, 'still gated: API not configured');
    // service-side enforcement: calling buy directly does nothing while gates are closed
    const before = calls.length;
    assert.equal(await app.buy(1, 0), null);
    assert.equal(calls.length, before, 'buy reached the wallet while gated');
    assert.ok(!calls.includes('eth_sendTransaction') && !calls.includes('personal_sign'));
    // equipping a skin not owned on chain is refused; classic is allowed
    session.skinId = 0; doc.getElementById('equip-classic').click(); assert.equal(session.skinId, 0);
  } finally { app.close(); }
});

// ---------------- legacy practice suite ----------------
await t('legacy practice suite passes (node --test web/tests/practice.test.mjs)', () => {
  const r = spawnSync(process.execPath, ['--test', path.join(WEB, 'tests/practice.test.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0, (r.stdout + r.stderr).slice(-1500));
  console.log('     ' + (r.stdout.match(/ℹ pass \d+/) || [''])[0]);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
