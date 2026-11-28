import { assertRedacted, RULES_HASH, sessionIdOf } from '../../backend/protocol/index.mjs';
import { RULES_VERSION, TICK_RATE } from '../../game/engine.mjs';
import { PRICE_IMD, epochOf, epochWindow } from '../../backend/protocol/schedule.mjs';
import { ApiError, fail, publicError } from './errors.mjs';
import { MAX_BODY_BYTES, decode, check, wsMessage } from './schema.mjs';
import { settings, Limiter, clientKey } from './limits.mjs';
import { BrowserSessions, sessionView, cookie, SESSION_COOKIE, receiptsFor } from './sessions.mjs';
import { portableEvidenceRoutes, RawJson } from '../verifier/transport.mjs';
import { createPaidGate } from './readiness.mjs';
import { createInternalHandler } from './peers.mjs';

export { ApiError, MAX_BODY_BYTES };
export const WS_PROTOCOL = 'peperun.v1';
const BASE_HEADERS = Object.freeze({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" });
const FORBIDDEN = new Set(['seedCiphertext', 'seedKeyRef', 'ciphertext', 'keyRef', 'privateKey', 'credential', 'credentials', 'engine', 'secret', 'authorization']);
function publicData(data) {
  assertRedacted(data);
  const walk = v => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (FORBIDDEN.has(k)) fail('INTERNAL'); walk(x); } };
  walk(data); return data;
}
export function normalizedHeaders(input = {}) {
  const headers = Object.create(null); let size = 0;
  for (const [key, value] of Object.entries(input)) {
    const k = key.toLowerCase();
    if (typeof value !== 'string' || Object.hasOwn(headers, k) || /[\r\n\0]/.test(value)) fail('INVALID_ARGUMENT');
    size += k.length + value.length; if (size > 8192) fail('PAYLOAD_TOO_LARGE'); headers[k] = value;
  }
  return headers;
}
function pathOf(value) {
  // No query strings, encoded path aliases, fragments, credentials, absolute URLs or arbitrary IDs.
  if (typeof value !== 'string' || value.length > 256 || !/^\/v1\/[a-z0-9/-]+$/.test(value)) fail('INVALID_PATH');
  return value;
}
const operationOf = path => typeof path === 'string' && path.startsWith('/v1/auth/') ? 'auth' :
  typeof path === 'string' && /^\/v1\/(verifier|witness)\//.test(path) ? 'peer' :
  typeof path === 'string' && path.startsWith('/v1/runs/') ? 'run' : 'read'; // portable pages/receipts are reads
const readPaths = new Map(['inventory', 'entry', 'entries', 'week', 'leaderboard'].map(x => ['/v1/read/' + x, x]));
// Player-retrievable timed transcript (backend/store/portable-inputs.mjs). Receipts are wallet-private; the sealed
// export is public, origin-free, hash-committed pages that any mirror can serve (services/verifier/transport.mjs).
export const PORTABLE_RECEIPTS_PATH = '/v1/portable/receipts';
const PORTABLE_PAGE_BYTES = 512 * 1024;
const portableCode = code => ['NOT_FOUND', 'INVALID_ARGUMENT', 'MANIFEST_STALE', 'BACKPRESSURE'].includes(code) ? code :
  code === 'NOT_SEALED' ? 'TERMINAL_UNSEALED' : code === 'EVIDENCE_TOO_LARGE' ? code : 'UNAVAILABLE';
const runPaths = new Map(['start', 'input', 'snapshot', 'disconnect', 'reconnect', 'refresh', 'finish', 'result'].map(x => ['/v1/runs/' + x, x]));

/** Injectable HTTP handler and transport-independent WS controller. Only raw, bounded wire bodies
 * enter handle(). All service instances are actual composition dependencies, not fabricated defaults.
 */
export function createApi({ allowedOrigins = [], admission, runtime, indexer, readiness, startWitness, witness, peerConfig, portable,
  clock = Date.now, monotonicClock = () => performance.now(), limits = {}, onEvent = () => {} } = {}) {
  const config = settings(limits), origins = new Set(allowedOrigins);
  for (const origin of origins) {
    let u; try { u = new URL(origin); } catch { fail('INVALID_ARGUMENT'); }
    if (u.protocol !== 'https:' || u.origin !== origin || u.username || u.password) fail('INVALID_ARGUMENT');
  }
  const limiter = new Limiter(config, monotonicClock), sessions = new BrowserSessions(config, clock, monotonicClock);
  const gate = createPaidGate({ admission, runtime, indexer, readiness, clock });
  const internal = createInternalHandler({ runtime, witness, peerConfig, clock });
  const transports = new Map(), connections = new Set(); let closed = false;
  // portable = { store: PortableInputStore, pager: createEvidencePager({ kind: 'portable' }) }; absent -> UNAVAILABLE, never a stub.
  const portableRoutes = portable?.pager ? portableEvidenceRoutes(portable.pager) : [];
  const portableRoute = path => { for (const r of portableRoutes) { const m = r.path.exec(path); if (m) return { r, params: m.slice(1) }; } return null; };
  const isPortablePublic = path => /^\/v1\/portable\/sessions\//.test(path);
  const event = (kind, status, code) => { try { onEvent(Object.freeze({ event: kind, status, code })); } catch {} };
  const json = (data, status = 200, extra = {}, privateReply = false) => {
    const body = JSON.stringify(privateReply ? data : publicData(data));
    if (Buffer.byteLength(body) > (privateReply ? 4 * 1024 * 1024 : 128 * 1024)) fail('UNAVAILABLE');
    return { status, headers: { ...BASE_HEADERS, ...extra }, body };
  };
  const errorReply = e => { const { status, error } = publicError(e); return json({ error }, status, status === 429 ? { 'retry-after': '1' } : {}); };
  function originOf(headers, required = true) {
    const origin = headers.origin;
    if (origin === undefined && !required) return undefined;
    if (!origins.has(origin) || ['cross-site'].includes(headers['sec-fetch-site'])) fail('ORIGIN_DENIED');
    return origin;
  }
  const cors = origin => origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {};
  function begin(request) {
    if (closed) fail('CLOSED');
    const client = clientKey(request.clientId);
    const release = limiter.acquire(client, operationOf(request.path));
    return { client, release };
  }
  async function paidStatus(session) {
    const report = await gate.inspect(session);
    if (typeof startWitness?.open !== 'function') { report.enabled = false; report.reasons.push({ code: 'WITNESS_ANCHOR_UNAVAILABLE', component: 'witness' }); }
    return report;
  }
  async function paid(session, op) {
    if (typeof startWitness?.open !== 'function') fail('PAID_DISABLED', [{ code: 'WITNESS_ANCHOR_UNAVAILABLE', component: 'witness' }]);
    await gate.assertAllowed(session, op); sessions.assertLive(session);
  }
  async function authenticated(headers, origin) {
    const s = sessions.authorize(headers, origin);
    if (!admission) fail('UNAVAILABLE');
    const a = await admission.authenticateSession(s.credential);
    if (a.wallet !== s.wallet || a.action !== s.action || a.sku !== s.sku) fail('UNAUTHENTICATED');
    sessions.assertLive(s); return s;
  }
  async function owner(session, id) {
    if (!indexer?.readModels?.entry) fail('UNAVAILABLE');
    const view = await indexer.readModels.entry(BigInt(id).toString());
    if (!view || view.status === 'unavailable') fail('UNAVAILABLE');
    if (view.data?.wallet?.toLowerCase() !== session.wallet) fail('UNAUTHENTICATED');
  }
  async function disconnectQuiet(binding) {
    if (!binding || !runtime) return;
    try { await runtime.disconnect(binding.sessionId, binding.token); } catch {}
  }
  async function anchorRun(session, issued, knownEntry) {
    const atMs = clock(), tick = issued.snapshot?.tick;
    const entry = knownEntry ?? await indexer.resolveEntry({ wallet: session.wallet, entryId: BigInt(issued.sessionId).toString() });
    if (!entry || entry.wallet.toLowerCase() !== session.wallet || entry.rulesHash !== RULES_HASH || !Number.isSafeInteger(tick)) fail('WITNESS_UNAVAILABLE');
    const anchor = await startWitness.open({ header: { chainId: 1, ledger: entry.ledger.toLowerCase(), sessionId: issued.sessionId, rulesHash: RULES_HASH, seedCommitment: issued.snapshot.seedCommitment } });
    // open is idempotent. Reject a new, retrospective anchor after a lost witness database or an
    // earlier failed start; reconnect/refresh must not turn an unanchored run into a paid attestation.
    if (anchor?.sessionId !== issued.sessionId || anchor.anchorKind !== 'open' || !Number.isSafeInteger(anchor.anchorMs) ||
      Math.abs(anchor.anchorMs - (atMs - tick * 1000 / TICK_RATE)) > 350) fail('WITNESS_UNAVAILABLE');
  }
  async function run(session, op, body, transport) {
    check(op, body); sessions.assertLive(session);
    if (!runtime) fail('UNAVAILABLE');
    if (op !== 'result' && op !== 'disconnect') await paid(session, op);
    if (op !== 'result' && (session.action !== 1 || session.sku !== 0)) fail('SESSION_SCOPE_MISMATCH');
    const id = op === 'start' ? sessionIdOf(body.entryId) : body.sessionId;
    await owner(session, id);
    const current = transports.get(id);
    if (current && current !== transport && op !== 'result') fail('TRANSPORT_IN_USE');
    if (transport?.binding && transport.binding.sessionId !== id) fail('TRANSPORT_IN_USE');
    // Reserve before crossing any runtime await; two WS/HTTP callers cannot race to attach a run.
    const reservation = transport ?? {};
    if (op !== 'result') transports.set(id, reservation);
    let result;
    try {
      if (op === 'start') {
        const entry = await indexer.resolveEntry({ wallet: session.wallet, entryId: body.entryId });
        if (!entry || entry.wallet.toLowerCase() !== session.wallet || entry.rulesHash !== RULES_HASH) fail('NOT_ELIGIBLE');
        result = await runtime.start({ ...body, credential: session.credential });
        try { await anchorRun(session, result, entry); }
        catch { await disconnectQuiet(result); fail('WITNESS_UNAVAILABLE'); }
      } else if (op === 'reconnect' || op === 'refresh') {
        result = await runtime[op]({ sessionId: id, credential: session.credential });
        if (result?.token) {
          try { await anchorRun(session, result); }
          catch { await disconnectQuiet(result); fail('WITNESS_UNAVAILABLE'); }
        }
      }
      else if (op === 'input') result = await runtime.input(id, body.token, body.events);
      else if (op === 'result') result = await runtime.result(id);
      else {
        result = await runtime[op === 'attach' ? 'snapshot' : op](id, body.token);
        if (op === 'attach') await anchorRun(session, { sessionId: id, snapshot: result });
      }
      try { sessions.assertLive(session); publicData(result); }
      catch (e) { if (result?.token) await disconnectQuiet(result); throw e; }
      if (transport) {
        if (result?.token) transport.binding = { sessionId: id, token: result.token };
        else if (op === 'attach') transport.binding = { sessionId: id, token: body.token };
        if (op === 'disconnect' || op === 'finish') transport.binding = null;
      }
      return result;
    } finally {
      if (transports.get(id) === reservation && (!transport || transport.binding?.sessionId !== id)) transports.delete(id);
    }
  }
  async function read(op, body) {
    check(op, body);
    const models = indexer?.readModels;
    if (!models) return { status: 'unavailable', asOf: null, data: null };
    if (op === 'inventory') return models.inventory(body.wallet.toLowerCase());
    if (op === 'entry') return models.entry(body.entryId);
    if (op === 'entries') return models.entriesByWallet(body.wallet.toLowerCase(), body);
    return models[op](body.epoch, body);
  }
  async function dispatch(req, lease) {
    const path = pathOf(req.path), headers = normalizedHeaders(req.headers), method = req.method;
    const isPeer = /^\/v1\/(verifier|witness)\//.test(path);
    const portablePublic = isPortablePublic(path);
    const origin = originOf(headers, !isPeer && !(path === '/v1/ready' || path === '/v1/free-play' || readPaths.has(path) || (portablePublic && method === 'GET')));
    const context = { headers, origin, client: lease.client };
    if (headers.authorization) fail('UNAUTHENTICATED'); // no browser bearer fallback bypasses logout
    if (!['GET', 'POST', 'OPTIONS'].includes(method)) fail('METHOD_NOT_ALLOWED');
    if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') fail('UNSUPPORTED_MEDIA_TYPE');
    const raw = req.body ?? '';
    if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) fail('BAD_JSON');
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) fail('PAYLOAD_TOO_LARGE');
    if (headers['content-length'] !== undefined && (!/^(0|[1-9][0-9]*)$/.test(headers['content-length']) || Number(headers['content-length']) !== Buffer.byteLength(raw))) fail('INVALID_ARGUMENT');
    if (method !== 'POST' && Buffer.byteLength(raw)) fail('INVALID_ARGUMENT');
    if (method === 'OPTIONS') {
      originOf(headers);
      const allowed = ['content-type', 'x-csrf-token', 'x-wallet-address'];
      if (!['GET', 'POST'].includes(headers['access-control-request-method']) || (headers['access-control-request-headers'] ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean).some(x => !allowed.includes(x))) fail('ORIGIN_DENIED');
      return json({}, 204, { ...cors(origin), 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': allowed.join(', '), 'access-control-max-age': '60' });
    }
    let body;
    if (method === 'POST') {
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type'] ?? '')) fail('UNSUPPORTED_MEDIA_TYPE');
      body = decode(raw);
    }
    if (isPeer) {
      if (headers.origin || headers.cookie || !internal) fail('UNAUTHENTICATED');
      const out = await internal({ method, path, headers, body: Buffer.isBuffer(raw) ? raw.toString('utf8') : raw });
      if (Buffer.byteLength(out.body) > 4 * 1024 * 1024) fail('UNAVAILABLE');
      return { ...out, headers: { ...BASE_HEADERS, ...out.headers } };
    }
    if (portablePublic) {
      if (method !== 'GET') fail('METHOD_NOT_ALLOWED');
      if (headers.cookie) fail('INVALID_ARGUMENT'); // public data: never mixed with a browser credential
      const match = portableRoute(path);
      if (!portable?.pager) fail('UNAVAILABLE');
      if (!match) fail('NOT_FOUND');
      let out;
      try { out = await match.r.run({ params: match.params }); } catch (e) { fail(portableCode(e?.code)); }
      const text = out instanceof RawJson ? out.text : JSON.stringify(out);
      if (Buffer.byteLength(text) > PORTABLE_PAGE_BYTES) fail('UNAVAILABLE');
      return { status: 200, headers: { ...BASE_HEADERS, ...cors(origin) }, body: text };
    }
    let value, extra = {};
    if (method === 'GET' && path === '/v1/ready') value = { freePlay: { enabled: true, mode: 'local' }, paid: await paidStatus() };
    else if (method === 'GET' && path === '/v1/free-play') {
      const epoch = epochOf(Math.floor(clock() / 1000));
      value = { enabled: true, mode: 'local', rulesVersion: RULES_VERSION, rulesHash: RULES_HASH, tickRate: TICK_RATE, paid: false,
        pricesIMD: Object.fromEntries(Object.entries(PRICE_IMD).map(([k, v]) => [k, String(v)])),
        splitBps: { jackpot: 5000, sink: 2500, developer: 2500 },
        sink: '0x000000000000000000000000000000000000dEaD', developer: '0x83027AD9d0D5374335086c539dADD1db983441B0',
        sinkDisclosure: 'Tokens transferred to the irrecoverable sink leave circulation; totalSupply remains unchanged.',
        permanentSkins: { first: 1, last: 20 }, royal: { sku: 21, extraLives: 1, expiresWeekly: true },
        week: epochWindow(epoch), payout: { shareBps: 10000, order: 'highest-verified-score', tie: 'lower-entry-id', noWinner: 'rollover' } };
    } else if (method === 'POST' && path === '/v1/auth/challenge') {
      check('challenge', body); sessions.capacity();
      if (!admission) fail('UNAVAILABLE');
      const challenge = await admission.requestChallenge({ ...body, wallet: body.wallet.toLowerCase(), origin, clientId: lease.client });
      const pending = sessions.challenge(challenge, context);
      value = { ...challenge, csrfToken: pending.csrfToken }; extra['set-cookie'] = pending.cookie;
    } else if (method === 'POST' && path === '/v1/auth/login') {
      check('login', body); const claim = sessions.claimProof(body, context);
      let success = false;
      try {
        if (!admission) fail('UNAVAILABLE');
        const upstream = await admission.createSession({ ...body, origin, clientId: lease.client });
        if (upstream.wallet.toLowerCase() !== claim.wallet) fail('UNAUTHENTICATED');
        const issued = sessions.issue(upstream, context); success = true;
        value = { ...sessionView(issued.session), csrfToken: issued.csrfToken }; extra['set-cookie'] = issued.cookies;
      } finally { claim.done(success); }
    } else if (path === '/v1/auth/session' && ['GET', 'POST'].includes(method)) {
      if (method === 'POST') check('empty', body);
      value = sessionView(await authenticated(headers, origin));
    }
    else if (path === '/v1/auth/logout' && method === 'POST') {
      check('empty', body); const s = sessions.authorize(headers, origin); sessions.revoke(s);
      value = { loggedOut: true }; extra['set-cookie'] = cookie(SESSION_COOKIE, '', 0);
    } else if (path === '/v1/admission/quote' && method === 'POST') {
      check('quote', body); const s = await authenticated(headers, origin); await paid(s, 'quote');
      if (s.action !== body.action || s.sku !== body.sku) fail('SESSION_SCOPE_MISMATCH');
      value = await admission.requestAdmission({ ...s.credential, ...body, clientId: lease.client });
      sessions.assertLive(s);
    } else if (runPaths.has(path) && method === 'POST') {
      const op = runPaths.get(path); check(op, body);
      value = await run(await authenticated(headers, origin), op, body);
      if (req.signal?.aborted && value?.token) { await disconnectQuiet(value); fail('CLOSED'); }
    } else if (path === PORTABLE_RECEIPTS_PATH && method === 'POST') {
      check('receipts', body); const s = await authenticated(headers, origin);
      if (!portable?.store) fail('UNAVAILABLE');
      value = receiptsFor(s, portable.store, body); sessions.assertLive(s);
    } else if (readPaths.has(path) && method === 'POST') value = await read(readPaths.get(path), body);
    else fail('NOT_FOUND');
    return json(value, 200, { ...cors(origin), ...extra });
  }
  async function handle(req, existingLease) {
    let lease;
    try {
      lease = existingLease ?? begin(req);
      const reply = await dispatch(req, lease); event('request', reply.status); return reply;
    } catch (e) {
      const out = errorReply(e);
      try { Object.assign(out.headers, cors(originOf(normalizedHeaders(req.headers), false))); } catch {}
      event('request', out.status, publicError(e).error.code); return out;
    } finally { lease?.release(); }
  }
  function upgrade(req) {
    const lease = begin(req);
    try {
      if (pathOf(req.path) !== '/v1/ws') fail('NOT_FOUND');
      const headers = normalizedHeaders(req.headers), origin = originOf(headers);
      if (headers.authorization || headers['sec-websocket-protocol'] !== WS_PROTOCOL) fail('UNAUTHENTICATED');
      const session = sessions.current(headers, origin);
      if (connections.size >= config.maxWebSockets || [...connections].filter(c => c.client === lease.client).length >= config.maxClientWebSockets) fail('CAPACITY');
      const c = { client: lease.client, session, binding: null, authenticated: false, closed: false, pending: 0, tail: Promise.resolve(), closeTransport: null };
      connections.add(c); return c;
    } finally { lease.release(); }
  }
  function closeConnection(c) {
    if (c.closing) return c.closing;
    c.closed = true;
    c.closing = (async () => {
      await c.tail.catch(() => {});
      const binding = c.binding; c.binding = null;
      if (binding && transports.get(binding.sessionId) === c) { transports.delete(binding.sessionId); await disconnectQuiet(binding); }
      connections.delete(c);
    })();
    return c.closing;
  }
  async function message(c, raw) {
    let release, decoded;
    try {
      if (c.closed || closed) fail('CLOSED');
      release = limiter.acquire(c.client, 'run');
      if (c.pending >= config.maxPendingMessages) fail('BACKPRESSURE');
      decoded = wsMessage(raw); c.pending++;
      const task = c.tail.catch(() => {}).then(async () => {
        if (c.closed) fail('CLOSED'); sessions.assertLive(c.session);
        if (!c.authenticated) {
          if (decoded.op !== 'auth') fail('UNAUTHENTICATED');
          const authSession = c.session;
          sessions.verifyProof(authSession, decoded.body.wallet, decoded.body.csrfToken);
          await admission.authenticateSession(authSession.credential); sessions.assertLive(authSession);
          if (c.session !== authSession) fail('UNAUTHENTICATED');
          c.authenticated = true; return sessionView(authSession);
        }
        if (decoded.op === 'auth') fail('INVALID_ARGUMENT');
        return run(c.session, decoded.op, decoded.body, c);
      });
      c.tail = task;
      try { return { id: decoded.id, ok: true, data: publicData(await task) }; }
      finally { c.pending--; }
    } catch (e) { event('ws-message', publicError(e).status, publicError(e).error.code); return { id: decoded?.id ?? null, ok: false, error: publicError(e).error }; }
    finally { release?.(); }
  }
  const offRevoke = sessions.onRevoke(key => { for (const c of connections) if (c.session.key === key) { c.closeTransport?.(); void closeConnection(c); } });
  const offRotate = sessions.onRotate((old, next) => {
    for (const c of connections) if (c.session.key === old.key && !c.closed) {
      c.session = next; c.authenticated = false; c.requireAuthTransport?.();
    }
  });
  return Object.freeze({ handle, begin, errorReply, upgrade, message, closeConnection, config,
    control(c) { if (c.closed) fail('CLOSED'); limiter.charge(c.client, 'control'); sessions.assertLive(c.session); },
    cleanup() { limiter.cleanup(); sessions.cleanup(); try { admission?.cleanup?.(); } catch {} },
    stats() { return { ...limiter.stats, webSockets: connections.size, transports: transports.size }; },
    async close() { closed = true; sessions.close(); await Promise.allSettled([...connections].map(closeConnection)); offRevoke(); offRotate(); },
  });
}
