// Test doubles for web/tests/session/check.mjs. Only the *outside world* is faked: the DOM, the wallet provider,
// the HTTP API client's SIWE session and the runtime behind the WebSocket. The page controller (web/js/main.mjs boot),
// the play controller, mountApp, createPaidRunClient, createWalletSession and the real game engine all run as shipped.
// Every client WS frame is validated by the real services/api/schema.mjs wsMessage(); every snapshot and input reply
// the fake runtime sends is validated by backend/protocol/schemas.mjs, so the doubles cannot drift from the contract.
import { randomBytes } from 'node:crypto';
import { wsMessage } from '../../../services/api/schema.mjs';
import { SCHEMAS, validate } from '../../../backend/protocol/schemas.mjs';

const hex32 = () => '0x' + randomBytes(32).toString('hex');
const token = () => randomBytes(32).toString('base64url');

// ---------------------------------------------------------------- minimal DOM
export class El {
  constructor(doc, tag, attrs = {}) {
    this.ownerDocument = doc; this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.id = attrs.id || ''; this.children = []; this.ls = {};
    this.dataset = {}; if ('data-paid' in attrs) this.dataset.paid = ''; this.hidden = 'hidden' in attrs; this.disabled = 'disabled' in attrs;
    this.textContent = ''; this.className = attrs.class || ''; this.type = attrs.type || ''; this.width = 912; this.height = 208;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn, o) { (this.ls[type] ||= []).push({ fn, capture: o === true || !!o?.capture }); }
  removeEventListener(type, fn) { this.ls[type] = (this.ls[type] || []).filter((l) => l.fn !== fn); }
  replaceChildren(...c) { this.children = c; }
  append(...c) { this.children.push(...c); }
  focus() { this.ownerDocument.activeElement = this; }
  async click() { for (const l of [...(this.ls.click || [])]) await l.fn({ type: 'click', isTrusted: true, target: this, preventDefault() {} }); }
  setPointerCapture() {} releasePointerCapture() {}
  closest() { return this.tagName === 'BUTTON' ? this : null; }
  getBoundingClientRect() { return { width: 912, height: 208 }; }
  getContext() { return null; }
}
export class Win extends EventTarget {
  constructor() { super(); this.ls = {}; this.location = { origin: 'https://peperun.imd.site', search: '' }; this.confirm = () => true; }
  addEventListener(type, fn, o) { (this.ls[type] ||= []).push({ fn, capture: o === true || !!o?.capture }); super.addEventListener(type, fn, o); }
  removeEventListener(type, fn, o) { this.ls[type] = (this.ls[type] || []).filter((l) => l.fn !== fn); super.removeEventListener(type, fn, o); }
  setInterval() { return 0; } clearInterval() {}
}
export function makeDoc(html) {
  const doc = { all: [], byId: new Map(), metas: [], ls: {}, hidden: false, activeElement: null };
  doc.body = new El(doc, 'body'); doc.activeElement = doc.body;
  for (const m of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    const attrs = {}; for (const a of m[2].matchAll(/([a-zA-Z-:]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const el = new El(doc, m[1], attrs); doc.all.push(el); if (attrs.id) doc.byId.set(attrs.id, el); if (m[1] === 'meta') doc.metas.push(el);
  }
  const walk = function* (els) { for (const e of els) { yield e; yield* walk(e.children); } };
  Object.assign(doc, {
    getElementById: (id) => doc.byId.get(id) || null,
    createElement: (tag) => new El(doc, tag),
    querySelector: (q) => { const n = q.match(/meta\[name="([^"]+)"\]/); return n ? doc.metas.find((m) => m.attrs.name === n[1]) || null : null; },
    querySelectorAll: (q) => (q === '[data-paid]' ? [...walk(doc.all)].filter((e) => e.dataset.paid !== undefined) : []),
    addEventListener: (t, fn) => { (doc.ls[t] ||= []).push({ fn }); },
    removeEventListener: (t, fn) => { doc.ls[t] = (doc.ls[t] || []).filter((l) => l.fn !== fn); },
  });
  return doc;
}
/** Dispatch like a browser: window capture listeners, then the target, then window bubble listeners. */
export function fire(win, target, type, props = {}) {
  const e = { type, isTrusted: true, eventPhase: 2, target, repeat: false, isComposing: false, defaultPrevented: false, pointerId: 1, ...props,
    composedPath: () => [target], preventDefault() { this.defaultPrevented = true; } };
  for (const l of [...(win.ls[type] || [])]) if (l.capture) l.fn(e);
  if (target !== win) for (const l of [...(target.ls[type] || [])]) l.fn(e);
  for (const l of [...(win.ls[type] || [])]) if (!l.capture) l.fn(e);
  return e;
}
export const fireDoc = (doc, type) => { for (const l of [...(doc.ls[type] || [])]) l.fn({ type, isTrusted: true }); };

// ---------------------------------------------------------------- wallet provider (EIP-1193 + EIP-6963 announcement)
export function makeProvider(win, { account = '0x' + '11'.repeat(20) } = {}) {
  const h = {}; const calls = [];
  const prov = {
    account, chain: '0x1', calls,
    request: async ({ method }) => { calls.push(method); if (method === 'eth_requestAccounts') return [prov.account]; if (method === 'eth_chainId') return prov.chain; throw Object.assign(new Error('unsupported'), { code: 4200 }); },
    on(ev, fn) { (h[ev] ||= []).push(fn); }, removeListener(ev, fn) { h[ev] = (h[ev] || []).filter((f) => f !== fn); },
    emit(ev, v) { for (const f of h[ev] || []) f(v); },
  };
  win.addEventListener('eip6963:requestProvider', () => win.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), {
    detail: { info: { uuid: '1b4d8f2e-3c5a-4b6d-8e7f-9a0b1c2d3e4f', name: 'MetaMask', icon: 'data:image/png;base64,iVBORw0KGgo=', rdns: 'io.metamask' }, provider: prov } })));
  return prov;
}

// ---------------------------------------------------------------- API client SIWE state (HTTP side faked)
export function makeApi() {
  const api = {
    wallet: null, csrf: null, signIns: [], nextWallet: null, forgets: 0,
    get signedInWallet() { return api.wallet; }, get csrfToken() { return api.csrf; },
    wsUrl: () => 'wss://api.peperun.test/v1/ws',
    async assertPaidOpen() {},
    async signIn({ walletSession, action, sku }) {
      const acct = api.nextWallet || walletSession.state().account; api.nextWallet = null;
      api.signIns.push({ action, sku, wallet: acct }); api.wallet = acct; api.csrf = token(); return { wallet: acct };
    },
    forget() { api.forgets++; api.wallet = null; api.csrf = null; },
    async run(op) { throw Object.assign(new Error(), { code: 'HTTP_NOT_USED_IN_TEST_' + op }); },
  };
  return api;
}

// ---------------------------------------------------------------- runtime behind the WebSocket (README contract)
export function makeRuntime({ api, engine, ticksPerSnapshot = 6 } = {}) {
  const srv = { sockets: [], frames: [], violations: [], sentSnapshots: 0, inputs: new Map(), reconnects: 0, generation: 1, token: null,
    sessionId: hex32(), seedCommitment: hex32(), seedBlockHash: hex32(), status: 'idle', held: 0, lastSeq: 0, cutoffAtMs: 0, royal: true,
    knobs: { dropAck: 0, closeBeforeAck: false, killNow: false, garbleNext: null, staleGenerationNext: false }, state: null, starts: [] };
  const step = (n) => { for (let i = 0; i < n && srv.state.alive; i++) srv.state = engine.stepRun(srv.state, srv.held); };
  const snap = () => {
    const st = srv.state;
    const s = { sessionId: srv.sessionId, seedCommitment: srv.seedCommitment, seedBlockHash: srv.seedBlockHash, generation: srv.generation,
      status: srv.status === 'active' && !st.alive ? 'finished' : srv.status, tick: st.tick, distanceMm: st.distanceMm, distanceM: Math.floor(st.distanceMm / 1000),
      speedMmPerSec: st.speedMmPerSec, heightPx: st.heightPx, ducking: st.ducking, alive: st.alive, royal: st.royal, livesLeft: st.livesLeft,
      royalUsed: st.savedAtTick >= 0, held: srv.held, lastSeq: srv.lastSeq, cutoffAtMs: srv.cutoffAtMs,
      obstacles: st.obstacles.filter((o) => o.xPx < 800 && o.xPx + o.widthPx > -500).map(({ id, kind, xMm, xPx, widthPx, bottomPx, heightPx }) => ({ id, kind, xMm, xPx, widthPx, bottomPx, heightPx })) };
    try { validate(SCHEMAS.liveSnapshot, s); } catch (e) { srv.violations.push('server snapshot off-contract: ' + e.message); }
    srv.sentSnapshots++;
    return s;
  };
  const startShape = () => { srv.token = token(); return { sessionId: srv.sessionId, token: srv.token, generation: srv.generation, royal: srv.royal, epoch: '2955', tickRate: 60, cutoffAtMs: srv.cutoffAtMs, limits: { maxCatchUpTicks: 8 }, snapshot: snap() }; };
  const BIT = { jump: 1, duck: 2 };
  class FakeWS {
    constructor(url, protocol) {
      this.url = url; this.protocol = protocol; this.authed = false; this.closed = false; srv.sockets.push(this);
      if (protocol !== 'peperun.v1' || !url.startsWith('wss://')) throw new Error('bad ws');
      queueMicrotask(() => this.onopen?.());
    }
    close(code = 1000) { if (this.closed) return; this.closed = true; queueMicrotask(() => this.onclose?.({ code })); }
    reply(id, ok, data) { if (!this.closed) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(ok ? { id, ok, data } : { id, ok, error: { code: data, message: data } }) })); }
    send(text) {
      if (this.closed) return;
      let m; try { m = wsMessage(text); } catch (e) { srv.violations.push('client frame off-contract: ' + text.slice(0, 200)); return this.close(1008); }
      const { id, op, body } = m; srv.frames.push({ op, body, socket: srv.sockets.indexOf(this) });
      if (!this.authed && op !== 'auth') { this.reply(id, false, 'UNAUTHENTICATED'); return this.close(1008); }
      if (op === 'auth') {
        if (body.csrfToken !== api.csrf || body.wallet !== api.wallet) { this.reply(id, false, 'UNAUTHENTICATED'); return this.close(1008); }
        this.authed = true; return this.reply(id, true, { wallet: body.wallet });
      }
      if (op === 'start') {
        srv.starts.push(body);
        if (!srv.state) { srv.state = engine.createRun(0x5eed, srv.royal); srv.status = 'active'; }
        return this.reply(id, true, startShape());
      }
      if (op === 'reconnect') {
        if (body.sessionId !== srv.sessionId) return this.reply(id, false, 'NOT_FOUND');
        if (++srv.reconnects > 1) return this.reply(id, false, 'RECONNECT_EXHAUSTED');
        srv.generation++; srv.status = 'active'; return this.reply(id, true, startShape());
      }
      if (op === 'refresh') return this.reply(id, true, startShape());
      const live = body.token === srv.token && body.sessionId === srv.sessionId;
      if (op === 'input') {
        if (!live) return this.reply(id, false, 'UNAUTHENTICATED');
        if (!srv.state.alive || srv.status !== 'active') return this.reply(id, false, 'SESSION_NOT_LIVE');
        const acks = [];
        for (const ev of body.events) {
          const dup = srv.inputs.has(ev.seq);
          if (!dup) {
            if (ev.seq !== srv.lastSeq + 1) return this.reply(id, false, 'INPUT_ORDER');
            const [kind, edge] = ev.action.split('_');
            srv.held = edge === 'start' ? srv.held | BIT[kind] : srv.held & ~BIT[kind];
            srv.inputs.set(ev.seq, { ...ev, tick: Math.max(1, srv.state.tick + 1) }); srv.lastSeq = ev.seq;
          }
          acks.push({ seq: ev.seq, tick: srv.inputs.get(ev.seq).tick, ...(dup ? { duplicate: true } : {}) });
        }
        try { validate(SCHEMAS.inputBatchResponse, acks); } catch (e) { srv.violations.push('input reply off-contract: ' + e.message); }
        if (srv.knobs.closeBeforeAck) { srv.knobs.closeBeforeAck = false; return this.close(1006); } // committed, ACK lost with the socket
        if (srv.knobs.dropAck > 0) { srv.knobs.dropAck--; return; } // committed, ACK never arrives
        return this.reply(id, true, acks);
      }
      if (op === 'snapshot') {
        if (!live) return this.reply(id, false, 'UNAUTHENTICATED');
        if (srv.knobs.garbleNext) { const g = srv.knobs.garbleNext; srv.knobs.garbleNext = null; return this.reply(id, true, g(snap())); }
        if (srv.knobs.killNow) { srv.knobs.killNow = false; while (srv.state.alive) step(60); }
        else step(ticksPerSnapshot);
        return this.reply(id, true, snap());
      }
      if (op === 'result') {
        const st = srv.state;
        return this.reply(id, true, { state: st.alive ? 'active' : 'finished', distanceMm: st.distanceMm, distanceM: Math.floor(st.distanceMm / 1000), royalUsed: st.savedAtTick >= 0, replayDigest: hex32() });
      }
      if (op === 'finish' || op === 'disconnect') { srv.token = null; return this.reply(id, true, { status: op === 'finish' ? 'finished' : 'disconnected' }); }
      return this.reply(id, false, 'NOT_FOUND');
    }
  }
  srv.dropSocket = () => { const s = srv.sockets.at(-1); s.close(1006); };
  return { srv, FakeWS };
}

// ---------------------------------------------------------------- presentation/audio recorders
export function recordingRenderer() {
  const draws = [];
  class R { constructor(canvas, sprites) { this.canvas = canvas; this.sprites = sprites; } resize() {} draw(view, opts) { draws.push({ view, opts }); } }
  return { R, draws };
}
export const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export async function until(pred, ms = 1500, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await settle(5); }
  throw new Error('timed out waiting for ' + what);
}
