// PEPE RUN browser session check. Run from the repository root: node web/tests/session/check.mjs
// Boots the real page controller (web/js/main.mjs boot) with the real engine, PracticeSession, RuntimeViewFeed,
// bindControls, GameAudio, mountApp, createPlayController, createWalletSession and createPaidRunClient on a minimal DOM.
// Only the outside world is faked (harness.mjs): wallet provider, SIWE HTTP state and the runtime behind the WS.
// Client frames are validated by services/api/schema.mjs; server snapshots/acks by backend/protocol/schemas.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeDoc, Win, fire, fireDoc, makeProvider, makeApi, makeRuntime, recordingRenderer, settle, until } from './harness.mjs';

globalThis.__PEPERUN_NO_AUTOBOOT__ = true;
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = path.resolve(WEB, '..');
const html = readFileSync(path.join(WEB, 'index.html'), 'utf8');
const engine = await import(new URL('../../../game/engine.mjs', import.meta.url).href);
const { boot } = await import('../../js/main.mjs');
const { GameAudio } = await import('../../js/audio.mjs');
const { PracticeRecords, PracticeAchievements } = await import('../../js/storage.mjs');
const { formatMeters } = await import('../../js/hud.mjs');
const { validRuntimeSnapshot, resultView } = await import('../../js/app/ui.mjs');
const backgrounds = JSON.parse(readFileSync(path.join(ROOT, 'media/backgrounds/backgrounds.json'), 'utf8'));

class Media extends EventTarget { constructor(src) { super(); this.src = src; this.currentTime = 0; } play() { return Promise.resolve(); } pause() {} load() {} }
globalThis.Audio = Media;
class RecAudio extends GameAudio {
  constructor() { super('file:///x/web/js/audio.mjs'); this.events = []; this.worlds = []; this.loadSfx = async () => {}; }
  onGameEvent(t, d) { this.events.push(t); return super.onGameEvent(t, d); }
  updateWorld(w) { this.worlds.push(w); return super.updateWorld(w); }
}
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const A = '0x' + '11'.repeat(20), B = '0x' + '22'.repeat(20), C = '0x' + '33'.repeat(20);
const VIEW_KEYS = new Set(['tick', 'distanceMm', 'speedMmPerSec', 'heightPx', 'vyQ8', 'airborne', 'ducking', 'alive', 'royal', 'livesLeft', 'savedAtTick', 'deathTick', 'skinId', 'obstacles', 'alpha', 'terminalAgeMs']);

let pass = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 5).join('\n     ')); }
}

async function page({ royal = true, cutoffAtMs = 0, inventories = {}, readiness } = {}) {
  const doc = makeDoc(html), win = new Win();
  const prov = makeProvider(win, { account: A });
  const api = makeApi();
  const { srv, FakeWS } = makeRuntime({ api, engine });
  srv.royal = royal; srv.cutoffAtMs = cutoffAtMs;
  const { R, draws } = recordingRenderer();
  const rafs = []; let now = 1000; const wall = { ms: Date.UTC(2026, 10, 28, 12) };
  const audio = new RecAudio();
  const records = new PracticeRecords(mem());
  const purchases = [];
  const services = {
    api,
    readiness: readiness || (async () => ({ paid: true, reasons: [], deployment: { chainId: 1 } })),
    inventory: async (acct) => inventories[acct.toLowerCase()] || { skins: [0], royalActive: false },
    purchase: async ({ action, sku }) => { purchases.push({ action, sku, wallet: api.wallet }); return { status: 'finalized', entryId: String(40 + purchases.length) }; },
    runtime: { timeoutMs: 60 },
  };
  const ctl = await boot({ doc, win, engine, Renderer: R, loadSprites: async () => ({ meta: { backgrounds } }), audio, raf: (f) => rafs.push(f),
    now: () => now, wall: () => wall.ms, ResizeObserver: null, WebSocket: FakeWS, services, records, achievements: new PracticeAchievements(mem()),
    vibrate: false, fetch: async () => { throw new Error('offline'); }, nav: {}, seedFn: () => 12345, play: { snapshotMs: 15, retryMs: 10 } });
  const $ = (id) => doc.getElementById(id);
  const step = (n = 1, dt = 16) => { for (let i = 0; i < n; i++) { now += dt; for (const f of rafs.splice(0)) f(now); } };
  const key = (type, code, props = {}) => fire(win, doc.body, type, { code, ...props });
  const inputs = () => srv.frames.filter((f) => f.op === 'input').flatMap((f) => f.body.events);
  const seqs = () => [...new Set(inputs().map((e) => e.seq))];
  async function connect() {
    await $('wallet-list').children[0].click();
    await until(() => ctl.app.state.gate?.enabled, 1500, 'paid gate open');
  }
  async function startPaid() {
    await connect();
    await $('buy-entry').click();
    await until(() => ctl.play.describe().phase === 'running', 1500, 'paid running');
    await until(() => ctl.play.describe().snapshots >= 2, 1500, 'snapshots');
  }
  return { doc, win, prov, api, srv, ctl, draws, audio, records, purchases, $, step, key, inputs, seqs, connect, startPaid, wall, now: () => now,
    close() { ctl.stop(); for (const s of srv.sockets) s.close(); } };
}

// ---------------------------------------------------------------- practice owner
await t('practice owner: keyboard starts practice, engine ticks locally, scene audio and presentation mounted', async () => {
  const p = await page();
  try {
    assert.equal(p.ctl.play.mode, 'practice');
    assert.ok(p.audio.events.includes('menu'), 'menu scene on entry');
    p.key('keydown', 'Space');
    assert.equal(p.ctl.session.phase, 'running');
    p.key('keyup', 'Space');
    p.step(30);
    assert.ok(p.ctl.session.cur.tick > 0, 'practice simulated');
    const last = p.draws.at(-1);
    assert.equal(last.opts.owner, 'practice');
    assert.ok(p.audio.events.includes('start'));
    assert.equal(p.srv.frames.length, 0, 'practice never talks to the runtime');
    await p.$('sound').click();
    assert.equal(p.audio.enabled, true); assert.equal(p.$('sound').getAttribute('aria-pressed'), 'true');
    await p.$('sound').click(); assert.equal(p.audio.enabled, false);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- paid start
await t('paid start: gate + finalized entry + WS auth/start contract; practice yields and stops ticking', async () => {
  const p = await page();
  try {
    p.key('keydown', 'Space'); p.key('keyup', 'Space'); p.step(10);
    assert.equal(p.ctl.session.phase, 'running');
    await p.startPaid();
    const ops = p.srv.frames.map((f) => f.op);
    assert.deepEqual(ops.slice(0, 2), ['auth', 'start']);
    assert.equal(p.srv.starts[0].requestId, 'entry-' + p.srv.starts[0].entryId, 'stable requestId for start retries');
    assert.equal(p.ctl.play.mode, 'paid');
    assert.equal(p.ctl.session.phase, 'paused', 'practice yielded the stage');
    const tick = p.ctl.session.cur.tick, plays = p.records.plays;
    p.step(60);
    assert.equal(p.ctl.session.cur.tick, tick, 'practice does not execute during a paid run');
    assert.equal(p.records.plays, plays, 'practice records nothing during a paid run');
    assert.equal(p.draws.at(-1).opts.owner, 'paid');
    assert.match(p.$('paid-run').textContent, /Paid run #\d+: running/);
    assert.deepEqual(p.srv.violations, []);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- inputs
await t('keyboard and trusted touch go only to createPaidRunClient as ordered edges; untrusted/meta keys do nothing', async () => {
  const p = await page();
  try {
    await p.startPaid();
    const practiceTick = p.ctl.session.cur ? p.ctl.session.cur.tick : null, practicePhase = p.ctl.session.phase;
    const press = p.key('keydown', 'Space');
    p.key('keydown', 'Space', { repeat: true });
    p.key('keyup', 'Space', { isTrusted: false }); // cannot release a held paid control
    fire(p.win, p.win, 'blur', { isTrusted: false });
    p.key('keyup', 'Space');
    p.ctl.play.controls.press('key:Space', 1, press); // can't reuse a consumed object
    p.key('keydown', 'ArrowUp', { eventPhase: 0 }); // no active dispatch
    p.key('keydown', 'ArrowUp', { isTrusted: false }); p.key('keyup', 'ArrowUp', { isTrusted: false });
    fire(p.win, p.$('btn-duck'), 'pointerdown', { pointerId: 7 }); fire(p.win, p.$('btn-duck'), 'pointerup', { pointerId: 7 });
    fire(p.win, p.$('btn-jump'), 'pointerdown', { pointerId: 8, isTrusted: false });
    fire(p.win, p.$('playfield'), 'pointerdown', { pointerId: 9 }); fire(p.win, p.$('playfield'), 'pointerup', { pointerId: 9 });
    p.key('keydown', 'Enter'); p.key('keydown', 'KeyP'); await p.$('pause').click();
    await until(() => p.ctl.play.describe().acked === 6, 1500, 'six edges acknowledged');
    assert.deepEqual(p.inputs().map((e) => [e.seq, e.action]), [[1, 'jump_start'], [2, 'jump_end'], [3, 'duck_start'], [4, 'duck_end'], [5, 'jump_start'], [6, 'jump_end']]);
    for (const e of p.inputs()) assert.ok(Number.isSafeInteger(e.clientTick) && e.clientTick <= p.srv.state.tick, 'clientTick is a received server tick');
    assert.equal(p.ctl.session.phase, practicePhase, 'practice not started/resumed'); assert.equal(p.ctl.session.cur ? p.ctl.session.cur.tick : null, practiceTick);
    assert.match(p.ctl.play.describe().message, /cannot be paused/);
    assert.deepEqual(p.srv.violations, []);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- snapshots
await t('only validated, whitelisted server snapshots are rendered through RuntimeViewFeed; HUD and world from server', async () => {
  const p = await page();
  try {
    await p.startPaid();
    await until(() => p.ctl.play.describe().snapshots >= 4, 1500, 'more snapshots');
    p.step(3);
    const v = p.draws.at(-1).view;
    for (const k of Object.keys(v)) assert.ok(VIEW_KEYS.has(k), 'view leaked ' + k);
    for (const o of v.obstacles) assert.deepEqual(Object.keys(o).sort(), ['bottomPx', 'heightPx', 'id', 'kind', 'widthPx', 'xPx']);
    const d = p.ctl.play.describe();
    assert.equal(p.$('hud-distance').textContent, formatMeters(d.distanceMm));
    assert.ok(p.audio.worlds.length >= 1, 'audio.updateWorld on live snapshots');
    const before = p.ctl.play.describe();
    p.srv.knobs.garbleNext = (s) => ({ ...s, generation: 99 });
    await until(() => p.ctl.play.describe().rejected === before.rejected + 1, 1000, 'foreign generation rejected');
    p.srv.knobs.garbleNext = (s) => ({ ...s, tick: 0 });
    await until(() => p.ctl.play.describe().rejected === before.rejected + 2, 1000, 'backwards tick rejected');
    p.srv.knobs.garbleNext = (s) => ({ ...s, distanceMm: 'NaN', seed: 'secret' });
    await until(() => p.ctl.play.describe().rejected === before.rejected + 3, 1000, 'malformed rejected');
    assert.ok(p.ctl.play.describe().tick >= before.tick, 'rejected snapshots never moved the view');
    assert.equal(validRuntimeSnapshot({ ...p.srv.state, generation: 1, obstacles: new Array(65).fill({ id: 1, kind: 'x', xPx: 0, widthPx: 1, bottomPx: 0, heightPx: 1 }) }), null);
    assert.equal(p.ctl.play.describe().phase, 'running');
  } finally { p.close(); }
});

// ---------------------------------------------------------------- lost ACK
await t('lost ACK: the same seq/action/clientTick is retried until acknowledged; no new seq or tick invented', async () => {
  const p = await page();
  try {
    await p.startPaid();
    p.srv.knobs.dropAck = 1;
    p.key('keydown', 'Space');
    await until(() => p.ctl.play.describe().acked === 1, 2000, 'ack after retry');
    const sent = p.inputs().filter((e) => e.seq === 1);
    assert.ok(sent.length >= 2, 'retried');
    assert.ok(sent.every((e) => e.action === sent[0].action && e.clientTick === sent[0].clientTick));
    assert.equal(p.srv.inputs.size, 1, 'server holds one input, the retry was a duplicate');
    p.key('keyup', 'Space');
    await until(() => p.ctl.play.describe().acked === 2, 1500, 'second edge');
    assert.deepEqual(p.seqs(), [1, 2]);
    assert.equal(p.ctl.play.describe().phase, 'running');
  } finally { p.close(); }
});

// ---------------------------------------------------------------- WS closure / reconnect generation
await t('WS closure: one reconnect on a new authenticated socket, generation advances, unacked retried, stale generation refused', async () => {
  const p = await page();
  try {
    await p.startPaid();
    p.srv.knobs.closeBeforeAck = true;
    p.key('keydown', 'Space');
    await until(() => p.ctl.play.describe().phase === 'running' && p.ctl.play.describe().generation === 2 && p.ctl.play.describe().acked === 1, 2000, 'reconnected');
    const second = p.srv.frames.filter((f) => f.socket === 1).map((f) => f.op);
    assert.deepEqual(second.slice(0, 3), ['auth', 'reconnect', 'input'], second.join(','));
    assert.deepEqual(p.seqs(), [1], 'same seq, no duplicate admission');
    const rej = p.ctl.play.describe().rejected;
    p.srv.knobs.garbleNext = (s) => ({ ...s, generation: 1 });
    await until(() => p.ctl.play.describe().rejected === rej + 1, 1000, 'old generation snapshot refused');
    // a second loss: the runtime refuses another reconnect; terminal, no pause, no practice fallback
    p.key('keyup', 'Space');
    await until(() => p.ctl.play.describe().acked === 2, 1000, 'release acked');
    p.srv.dropSocket();
    await until(() => p.ctl.play.describe().phase === 'terminal', 2000, 'terminal after refused reconnect');
    assert.match(p.ctl.play.describe().message || '', /Reconnect refused|runtime result|Waiting/i);
    assert.equal(p.ctl.play.mode, 'paid'); assert.notEqual(p.ctl.session.phase, 'running');
    assert.equal(p.srv.reconnects, 2);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- SIWE renewal
await t('same-wallet SIWE renewal re-authenticates the same socket; a different wallet invalidates', async () => {
  const p = await page();
  try {
    await p.startPaid();
    const sockets = p.srv.sockets.length, gen = p.ctl.play.describe().generation;
    assert.equal(p.$('paid-renew').hidden, false);
    assert.equal(await p.ctl.app.renew(), true);
    assert.equal(p.api.signIns.at(-1).action, 1); assert.equal(p.api.signIns.at(-1).sku, 0);
    const lastAuth = p.srv.frames.filter((f) => f.op === 'auth').at(-1);
    assert.equal(lastAuth.socket, sockets - 1, 'auth frame on the existing socket');
    assert.equal(lastAuth.body.csrfToken, p.api.csrf);
    assert.equal(p.srv.sockets.length, sockets); assert.equal(p.ctl.play.describe().generation, gen);
    assert.equal(p.srv.frames.filter((f) => f.op === 'start' || f.op === 'reconnect').length, 1, 'run unchanged');
    p.key('keydown', 'Space');
    await until(() => p.ctl.play.describe().acked === 1, 1000, 'inputs after renewal');
    p.api.nextWallet = B;
    assert.equal(await p.ctl.app.renew(), false);
    assert.equal(p.ctl.play.describe().phase, 'invalidated');
  } finally { p.close(); }
});

// ---------------------------------------------------------------- tab suspension
await t('tab suspension: not a pause, held edges released, hidden presses dropped, immediate snapshot on return', async () => {
  const p = await page();
  try {
    await p.startPaid();
    p.key('keydown', 'Space');
    await until(() => p.ctl.play.describe().acked === 1, 1000, 'press acked');
    p.doc.hidden = true; fireDoc(p.doc, 'visibilitychange');
    await until(() => p.ctl.play.describe().acked === 2, 1000, 'release sent on hide');
    assert.deepEqual(p.inputs().map((e) => e.action), ['jump_start', 'jump_end']);
    p.key('keydown', 'ArrowDown');
    await settle(30);
    assert.equal(p.seqs().length, 2, 'no edge while hidden');
    assert.equal(p.ctl.play.describe().phase, 'running', 'paid run is not paused');
    assert.match(p.ctl.play.describe().message, /not a pause/);
    assert.ok(['ready', 'paused'].includes(p.ctl.session.phase), 'practice not resumed');
    p.key('keyup', 'ArrowDown');
    const snaps = p.ctl.play.describe().snapshots;
    p.doc.hidden = false; fireDoc(p.doc, 'visibilitychange');
    await until(() => p.ctl.play.describe().snapshots > snaps, 1000, 'snapshot after return');
    assert.deepEqual(p.seqs(), [1, 2]);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- terminal / finality
await t('terminal: server death -> authoritative result, finality copy, no inputs, explicit return to practice', async () => {
  const p = await page();
  try {
    await p.startPaid();
    p.srv.knobs.killNow = true;
    await until(() => p.ctl.play.describe().result, 2000, 'result');
    const d = p.ctl.play.describe();
    assert.equal(d.phase, 'terminal'); assert.equal(d.result.state, 'finished');
    assert.equal(d.result.distanceM, Math.floor(p.srv.state.distanceMm / 1000));
    assert.match(p.$('paid-run').textContent, /Not yet independently verified, accepted on chain or paid out/);
    assert.equal(p.audio.events.filter((e) => e === 'death').length, 1);
    p.step(5);
    const v = p.draws.at(-1).view;
    assert.equal(v.alive, false); assert.ok(Number.isFinite(v.terminalAgeMs));
    assert.equal(p.draws.at(-1).opts.phase, 'dead');
    const n = p.inputs().length;
    p.key('keydown', 'Space'); p.key('keyup', 'Space'); await settle(30);
    assert.equal(p.inputs().length, n, 'no inputs after terminal');
    assert.ok(['ready', 'paused'].includes(p.ctl.session.phase), 'no hidden practice fallback');
    assert.equal(p.$('paid-exit').hidden, false);
    assert.equal(p.$('primary').textContent, 'Back to practice');
    await p.$('primary').click();
    assert.equal(p.ctl.play.mode, 'practice');
    p.key('keydown', 'Space'); p.step(1);
    assert.ok(['running', 'countdown'].includes(p.ctl.session.phase), 'practice resumes only after the explicit return');
    assert.ok(p.srv.sentSnapshots > 0); assert.deepEqual(p.srv.violations, []);
  } finally { p.close(); }
});

await t('terminal cutoff: inputs stop at the server cutoff and the state says so', async () => {
  const p = await page({ cutoffAtMs: Date.UTC(2026, 10, 29, 19, 30) });
  try {
    await p.startPaid();
    p.key('keydown', 'Space'); await until(() => p.ctl.play.describe().acked === 1, 1000, 'pre-cutoff input');
    p.wall.ms = Date.UTC(2026, 10, 29, 19, 30); p.step(1);
    await until(() => p.ctl.play.describe().cutoff, 500, 'cutoff');
    await until(() => p.seqs().length === 2, 1000, 'held key released at cutoff');
    p.key('keydown', 'ArrowDown'); await settle(30);
    assert.equal(p.seqs().length, 2, 'no inputs past cutoff');
    assert.match(p.ctl.play.describe().message, /cutoff/);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- wallet invalidation
await t('account change mid-run: run control dropped, inventory/Royal/equipment/claims cleared, late replies cannot restore', async () => {
  const gates = [];
  const p = await page({ inventories: { [A]: { skins: [0, 3], royalActive: true } },
    readiness: (acct) => (acct === A ? Promise.resolve({ paid: true, reasons: [], deployment: { chainId: 1 } }) : new Promise((r) => gates.push(r))) });
  try {
    await p.connect();
    await until(() => p.ctl.app.state.inventory, 1000, 'inventory');
    assert.match(p.$('royal-state').textContent, /Royal active/);
    const equip3 = p.$('shop').children[2].children[1]; assert.equal(equip3.textContent, 'Equip'); await equip3.click();
    assert.equal(p.ctl.session.skinId, 3);
    await p.$('buy-entry').click();
    await until(() => p.ctl.play.describe().phase === 'running', 1500, 'running');
    const sock = p.srv.sockets.at(-1);
    p.prov.account = B; p.prov.emit('accountsChanged', [B]);
    assert.equal(p.ctl.play.describe().phase, 'invalidated');
    await settle(5); assert.equal(sock.closed, true, 'transport closed');
    assert.equal(p.ctl.app.state.inventory, null); assert.equal(p.ctl.session.skinId, 0);
    assert.match(p.$('royal-state').textContent, /Not connected/); assert.equal(p.ctl.app.state.claims.length, 0);
    assert.equal(p.api.wallet, null, 'SIWE session forgotten');
    const n = p.inputs().length; p.key('keydown', 'Space'); await settle(30); assert.equal(p.inputs().length, n);
    assert.ok(['ready', 'paused'].includes(p.ctl.session.phase), 'no practice fallback');
    // B's readiness is still pending; switch to C, then let B's reply arrive late
    await until(() => gates.length === 1, 500, 'B readiness pending');
    p.prov.account = C; p.prov.emit('accountsChanged', [C]);
    await until(() => gates.length === 2, 500, 'C readiness pending');
    gates[0]({ paid: true, reasons: [], deployment: { chainId: 1 } });
    await settle(20);
    assert.equal(p.ctl.app.state.inventory, null, 'late reply for B did not apply');
    gates[1]({ paid: true, reasons: [], deployment: { chainId: 1 } }); await settle(20);
    assert.equal(p.ctl.app.state.inventory?.skins?.includes(3) ?? false, false, 'previous account inventory never restored');
    assert.match(p.$('paid-run').textContent, /invalidated/);
    assert.equal(p.$('paid-exit').hidden, false);
    await p.$('paid-exit').click(); assert.equal(p.ctl.play.mode, 'practice');
  } finally { p.close(); }
});

await t('chain change and provider disconnect also invalidate the paid run', async () => {
  for (const change of [(p) => { p.prov.chain = '0xaa36a7'; p.prov.emit('chainChanged', '0xaa36a7'); }, (p) => p.prov.emit('disconnect')]) {
    const p = await page();
    try {
      await p.startPaid();
      change(p);
      assert.equal(p.ctl.play.describe().phase, 'invalidated');
      assert.match(p.ctl.play.describe().message, /WRONG_CHAIN|WALLET_DISCONNECTED/);
      for (const b of p.doc.querySelectorAll('[data-paid]')) assert.equal(b.disabled, true);
    } finally { p.close(); }
  }
});

await t('late paid start reply after invalidation does not take the stage back', async () => {
  const p = await page();
  try {
    await p.connect();
    const click = p.$('buy-entry').click();
    await until(() => p.ctl.play.describe().owner === 'paid', 1000, 'starting');
    p.prov.account = B; p.prov.emit('accountsChanged', [B]);
    await click; await settle(30);
    assert.notEqual(p.ctl.play.describe().phase, 'running');
    const n = p.inputs().length; p.key('keydown', 'Space'); await settle(20); assert.equal(p.inputs().length, n);
  } finally { p.close(); }
});

await t('result view whitelists runtime result states', () => {
  assert.match(resultView({ state: 'finished', distanceMm: 12345 }).text, /Not yet independently verified/);
  assert.match(resultView({ state: 'accepted', distanceMm: 1000 }).text, /finalized/);
  assert.match(resultView({ state: '<b>x</b>' }).text, /bx/);
  assert.equal(resultView(null), null);
});

// Rotation and pointer loss must release the current owner, including reconnect.
await t('orientation releases paid holds and resumes new keyboard/touch edges after practice transition', async () => {
  const p = await page();
  try {
    p.key('keydown', 'Space'); p.key('keyup', 'Space'); p.step(3);
    await p.startPaid();
    const frozen = p.ctl.session.cur.tick, plays = p.records.plays;
    fire(p.win, p.$('btn-duck'), 'pointerdown', { pointerId: 4 });
    await until(() => p.ctl.play.describe().acked === 1);
    fire(p.win, p.win, 'orientationchange', { isTrusted: false });
    assert.equal(p.$('btn-duck').getAttribute('aria-pressed'), 'true');
    fire(p.win, p.win, 'orientationchange');
    await until(() => p.ctl.play.describe().acked === 2);
    assert.equal(p.$('btn-duck').getAttribute('aria-pressed'), 'false');
    fire(p.win, p.$('btn-duck'), 'pointercancel', { pointerId: 4 });
    p.key('keydown', 'Space'); p.key('keyup', 'Space');
    await until(() => p.ctl.play.describe().acked === 4);
    assert.deepEqual(p.inputs().map(e => e.action), ['duck_start', 'duck_end', 'jump_start', 'jump_end']);
    p.srv.dropSocket();
    await until(() => p.ctl.play.describe().generation === 2 && p.ctl.play.describe().phase === 'running');
    fire(p.win, p.$('btn-duck'), 'pointerdown', { pointerId: 5 });
    await until(() => p.ctl.play.describe().acked === 5);
    fire(p.win, p.win, 'blur');
    await until(() => p.ctl.play.describe().acked === 6);
    fire(p.win, p.$('btn-jump'), 'pointerdown', { pointerId: 6 });
    // Release outside the pad, as when capture is unavailable.
    fire(p.win, p.doc.body, 'pointerup', { pointerId: 6 });
    await until(() => p.ctl.play.describe().acked === 8);
    assert.equal(p.$('btn-jump').getAttribute('aria-pressed'), 'false');
    p.step(10);
    assert.equal(p.ctl.session.cur.tick, frozen);
    assert.equal(p.records.plays, plays);
    assert.equal(p.audio.hidden, false);
  } finally { p.close(); }
});

await t('multiple pointers keep pad pressed until last release; cancellation and blur clear it', async () => {
  const p = await page();
  try {
    await p.startPaid();
    for (const pointerId of [10, 11]) fire(p.win, p.$('btn-duck'), 'pointerdown', { pointerId });
    await until(() => p.ctl.play.describe().acked === 1);
    fire(p.win, p.$('btn-duck'), 'pointerup', { pointerId: 10 });
    assert.equal(p.$('btn-duck').getAttribute('aria-pressed'), 'true');
    fire(p.win, p.$('btn-duck'), 'pointercancel', { pointerId: 11 });
    await until(() => p.ctl.play.describe().acked === 2);
    assert.equal(p.$('btn-duck').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(p.inputs().map(e => e.action), ['duck_start', 'duck_end']);
  } finally { p.close(); }
});

// ---------------------------------------------------------------- neighbouring suites still pass
// Contract bytecode/pins have a separate batch owner. Opt in to that suite
// without making input lifecycle regressions depend on release-artifact timing.
for (const [name, file] of [['app check', 'web/tests/app/check.mjs'], ['render check', 'web/tests/render/check.mjs'],
  ...(process.argv.includes('--with-chain') ? [['chain check', 'web/js/chain/check.mjs']] : [])]) {
  await t(name + ' passes (' + file + ')', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, file)], { encoding: 'utf8', cwd: ROOT, timeout: 240000 });
    assert.equal(r.status, 0, (r.stdout + r.stderr).slice(-1500));
  });
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
