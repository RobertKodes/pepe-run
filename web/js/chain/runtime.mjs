// Paid runtime client over the API WebSocket (subprotocol peperun.v1), per services/api/README.md.
// Distinct from local practice: it never simulates, scores or stores a paid run locally. Inputs are acknowledged only
// when the server returns their assigned ticks (after witness ACK and durable commit); unacknowledged inputs are
// retried with the same seq/action after reconnect. Tokens live only in memory.
import { fail, ChainError } from './abi.mjs';

export const WS_PROTOCOL = 'peperun.v1';
export const RUN_ACTIONS = Object.freeze(['jump_start', 'jump_end', 'duck_start', 'duck_end']);
const MAX_EVENTS = 16;
const SESSION = /^0x[0-9a-f]{64}$/;

/**
 * @param o.api        api.mjs client (signed in for action 1 / sku 0)
 * @param o.WebSocket  WebSocket constructor (browser global by default)
 * @param o.timeoutMs  per-command reply deadline
 */
export function createPaidRunClient({ api, WebSocket = globalThis.WebSocket, timeoutMs = 5000, onState, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!api || typeof WebSocket !== 'function') fail('RUNTIME_NOT_CONFIGURED');
  let ws = null, nextId = 1, seq = 0, sessionId = null, token = null, run = null, status = 'idle', acked = 0, closed = false;
  let flushing = null, lastSnapshot = null;
  const pending = new Map();           // correlation id -> {resolve, reject, timer}
  const unacked = new Map();           // seq -> event (kept until the server assigns a tick)
  const ticks = new Map();             // seq -> server-assigned tick
  const publish = () => { if (!closed) onState?.(state()); };
  const state = () => Object.freeze({ mode: 'paid', status, sessionId, generation: run?.generation ?? null, royal: run?.royal ?? null,
    cutoffAtMs: run?.cutoffAtMs ?? null, lastAckedSeq: acked, unacked: unacked.size, nextSeq: seq + 1, closed });
  const setStatus = s => { status = s; publish(); };

  function failAll(code) { for (const [, p] of pending) { clearTimer(p.timer); p.reject(new ChainError(code)); } pending.clear(); }
  function open() {
    return new Promise((resolve, reject) => {
      const sock = new WebSocket(api.wsUrl(), WS_PROTOCOL);
      let opened = false;
      sock.onopen = () => { if (sock.protocol && sock.protocol !== WS_PROTOCOL) { sock.close(1002); return reject(new ChainError('WS_PROTOCOL')); } opened = true; resolve(sock); };
      sock.onerror = () => { if (!opened) reject(new ChainError('WS_UNAVAILABLE')); };
      sock.onclose = () => {
        if (ws === sock) { ws = null; failAll('WS_CLOSED'); if (status === 'running' || status === 'reconnecting') setStatus('disconnected'); }
        if (!opened) reject(new ChainError('WS_UNAVAILABLE'));
      };
      sock.onmessage = (m) => {
        if (ws !== sock && opened) return; // a superseded socket can never resolve a current command
        if (typeof m.data !== 'string' || m.data.length > 131072) return sock.close(1003);
        let msg; try { msg = JSON.parse(m.data); } catch { return sock.close(1007); }
        const p = pending.get(msg?.id); if (!p) return;
        pending.delete(msg.id); clearTimer(p.timer);
        if (msg.ok === true) p.resolve(msg.data);
        else { const e = new ChainError(typeof msg.error?.code === 'string' ? msg.error.code : 'RUNTIME_ERROR'); if (Array.isArray(msg.error?.reasons)) e.reasons = msg.error.reasons; p.reject(e); }
      };
    });
  }
  function command(op, body) {
    if (!ws) return Promise.reject(new ChainError('WS_CLOSED'));
    const id = `c-${nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { pending.delete(id); reject(new ChainError('RUNTIME_TIMEOUT')); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, op, body }));
    });
  }
  async function connect() {
    if (!api.csrfToken || !api.signedInWallet) fail('NOT_SIGNED_IN');
    const sock = await open();
    if (closed) { try { sock.close(1000); } catch {} fail('WS_CLOSED'); }
    ws = sock;
    await command('auth', { wallet: api.signedInWallet, csrfToken: api.csrfToken });
  }
  function adopt(r) {
    if (!r || typeof r !== 'object') fail('RUNTIME_BAD_RESPONSE');
    if (r.token === undefined && r.state) { token = null; setStatus('terminal'); return r; } // terminal/expired result
    if (!SESSION.test(r.sessionId) || typeof r.token !== 'string' || !r.token) fail('RUNTIME_BAD_RESPONSE');
    if (sessionId && r.sessionId !== sessionId) fail('RUNTIME_BAD_RESPONSE');
    if (!Number.isSafeInteger(r.generation) || (run && r.generation < run.generation)) fail('STALE_GENERATION');
    sessionId = r.sessionId; token = r.token; run = Object.freeze({ generation: r.generation, royal: r.royal === true, epoch: r.epoch, tickRate: r.tickRate, cutoffAtMs: r.cutoffAtMs, limits: r.limits });
    if (r.snapshot && typeof r.snapshot === 'object') lastSnapshot = r.snapshot;
    setStatus('running'); return r;
  }
  // Single-flight: concurrent input() calls share one flush loop, so a seq is never in two frames at once.
  function flush() {
    if (!flushing) flushing = doFlush().finally(() => { flushing = null; });
    return flushing;
  }
  async function doFlush() {
    while (status === 'running' && unacked.size) {
      const events = [...unacked.values()].slice(0, MAX_EVENTS);
      const reply = await command('input', { sessionId, token, events });
      if (!Array.isArray(reply)) fail('RUNTIME_BAD_RESPONSE');
      let progressed = false;
      for (const a of reply) {
        if (!unacked.has(a?.seq) || !Number.isSafeInteger(a.tick)) continue; // ignore anything we did not send
        ticks.set(a.seq, a.tick); unacked.delete(a.seq); acked = Math.max(acked, a.seq); progressed = true;
      }
      if (!progressed) fail('INPUT_NOT_ACKNOWLEDGED');
    }
  }
  return Object.freeze({
    state,
    /** Start the finalized paid entry returned by purchase.mjs. requestId must be reused on retry. */
    async start({ entryId, requestId }) {
      if (typeof entryId !== 'string' || !/^[1-9][0-9]{0,77}$/.test(entryId)) fail('INVALID_ENTRY');
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(requestId)) fail('INVALID_REQUEST_ID');
      await api.assertPaidOpen();
      if (!ws) await connect();
      if (sessionId) fail('RUN_ALREADY_BOUND'); // one client binds one run; create a new client for the next run
      seq = 0; acked = 0; unacked.clear(); ticks.clear();
      return adopt(await command('start', { entryId, requestId }));
    },
    /** Queue an input edge. Resolves once the server acknowledged every queued edge (or rejects; the edge stays queued). */
    async input(action, clientTick) {
      if (status !== 'running') fail('RUN_NOT_ACTIVE');
      if (!RUN_ACTIONS.includes(action) || !Number.isSafeInteger(clientTick) || clientTick < 0) fail('INVALID_INPUT');
      const s = ++seq; unacked.set(s, Object.freeze({ seq: s, clientTick, action }));
      await flush(); return ticks.get(s);
    },
    tickOf: s => ticks.get(s),
    /** Retry every unacknowledged edge with its original seq/action (after a lost ACK / timeout). */
    retry: () => (status === 'running' && ws ? flush() : Promise.reject(new ChainError(ws ? 'RUN_NOT_ACTIVE' : 'WS_CLOSED'))),
    /** The snapshot returned inside the latest start-shaped response (start/reconnect/refresh), if any. */
    initialSnapshot: () => lastSnapshot,
    get generation() { return run?.generation ?? null; },
    snapshot: () => (token ? command('snapshot', { sessionId, token }) : Promise.reject(new ChainError('RUN_NOT_ACTIVE'))),
    async refresh() { return adopt(await command('refresh', { sessionId })); },
    /** After transport loss: new authenticated socket, single runtime reconnect, then retry unacked inputs (same seqs). */
    async reconnect() {
      if (!sessionId) fail('RUN_NOT_ACTIVE');
      if (closed) fail('WS_CLOSED');
      if (ws) { const old = ws; ws = null; failAll('WS_CLOSED'); try { old.close(1000); } catch {} }
      setStatus('reconnecting');
      try { await connect(); } catch (e) { if (ws) { try { ws.close(1000); } catch {} ws = null; } setStatus('disconnected'); throw e; }
      let r;
      try { r = adopt(await command('reconnect', { sessionId })); }
      catch (e) { if (status === 'reconnecting') setStatus('disconnected'); throw e; }
      if (status === 'running') await flush();
      return r;
    },
    /** Re-authenticate this socket after a SIWE renewal (api.signIn) without touching the run. */
    reauth: () => command('auth', { wallet: api.signedInWallet, csrfToken: api.csrfToken }),
    async finish() { const r = await command('finish', { sessionId, token }); token = null; setStatus('terminal'); return r; },
    async disconnect() { const r = await command('disconnect', { sessionId, token }); token = null; setStatus('disconnected'); return r; },
    /** Authoritative server result. 'finished' is not verified, on-chain accepted or paid out. */
    result: () => (ws ? command('result', { sessionId }) : api.run('result', { sessionId })),
    /** Drop the transport and stop publishing: late replies can no longer reach the caller. */
    close() { closed = true; const old = ws; ws = null; failAll('WS_CLOSED'); token = null; if (old) { try { old.close(1000); } catch {} } },
  });
}
