// HTTP front of the arcade server: JSON API under /v1, the operator setup page under /setup and /admin,
// and the built site for everything else.
import { createServer } from 'node:http';
import { ApiError } from './arcade.mjs';
import { epochOf } from './chain.mjs';

const MAX_BODY = 512 * 1024; // a two-hour replay is far smaller than this
const json = (res, status, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(text);
};

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new ApiError('BODY_TOO_LARGE', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new ApiError('INVALID_JSON')); } });
    req.on('error', reject);
  });
}

/** Fixed-window limiter per client address. */
function limiter(perMinute) {
  const hits = new Map();
  let windowStart = Date.now();
  return (key) => {
    const t = Date.now();
    if (t - windowStart > 60_000) { hits.clear(); windowStart = t; }
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return n <= perMinute;
  };
}

/**
 * @param o.arcade        createArcade() instance, a function returning the current one (it may appear after
 *                        "go live" on the setup page), or null for a practice-only site
 * @param o.practice      { submit, board } used while there is no arcade
 * @param o.staticHandler async (req, res) for non-API paths
 * @param o.admin         optional createAdmin() instance (setup page)
 * @param o.deployment    optional () => public deployment descriptor for the site, or null
 * @param o.dev           optional { rpc(method, params), wallet } local test chain exposed at /dev/rpc
 */
export function createHttp({ arcade, practice, staticHandler, allowedOrigin = null, trustProxy = false, dev = null, admin = null, deployment = () => null, log = () => {} }) {
  const current = typeof arcade === 'function' ? arcade : () => arcade;
  const readLimit = limiter(240), writeLimit = limiter(40);
  const clientOf = (req) => (trustProxy && typeof req.headers['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
  const cors = (req) => {
    const origin = req.headers.origin;
    return allowedOrigin && origin === allowedOrigin
      ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', vary: 'Origin' } : {};
  };
  const needArcade = () => current() ?? (() => { throw new ApiError('PAID_PLAY_NOT_CONFIGURED', 503); })();

  async function route(req, url) {
    const path = url.pathname, get = req.method === 'GET', post = req.method === 'POST';
    const a = current();
    if (get && path === '/v1/state') {
      if (!a) return { paid: false, dev: false };
      return { paid: true, dev: !!dev, devWallet: dev?.wallet ?? null, ...(await a.state()) };
    }
    if (get && path === '/v1/deployment') {
      const d = deployment();
      if (!d) throw new ApiError('PAID_PLAY_NOT_CONFIGURED', 503);
      return d;
    }
    if (get && path === '/v1/leaderboard') {
      const st = await needArcade().state();
      const epoch = url.searchParams.has('epoch') ? Number(url.searchParams.get('epoch')) : st.epoch;
      if (!Number.isSafeInteger(epoch) || epoch < 0) throw new ApiError('INVALID_EPOCH');
      return { epoch, rows: needArcade().leaderboard(epoch) };
    }
    if (get && path === '/v1/history') return { weeks: needArcade().history() };
    if (get && path === '/v1/player') return needArcade().player(url.searchParams.get('wallet') ?? '', (await needArcade().state()).epoch);
    if (get && path === '/v1/practice') return { rows: a ? a.practiceBoard() : practice.board() };
    if (post && path === '/v1/practice') return (a ? a.practiceSubmit : practice.submit)(await readBody(req));
    if (post && path === '/v1/quote') return needArcade().quote(await readBody(req));
    if (post && path === '/v1/run/start') return needArcade().start(await readBody(req));
    if (post && path === '/v1/run/submit') return needArcade().submit(await readBody(req));
    if (post && path === '/dev/rpc' && dev) {
      const { method, params } = await readBody(req);
      if (typeof method !== 'string') throw new ApiError('INVALID_JSON');
      return { result: await dev.rpc(method, params ?? []) };
    }
    throw new ApiError('NOT_FOUND', 404);
  }

  const server = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: { code: 'BAD_URL' } }); }
    const client = clientOf(req);
    if (admin && (url.pathname.startsWith('/setup') || url.pathname.startsWith('/admin/'))) {
      if (!writeLimit(client + '|admin')) return json(res, 429, { error: { code: 'RATE_LIMITED' } });
      try { if (await admin.handle(req, res, url, client, readBody)) return; } catch { return res.destroy(); }
    }
    if (!url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/dev/')) {
      try { return await staticHandler(req, res); } catch { return res.destroy(); }
    }
    const headers = cors(req);
    if (req.method === 'OPTIONS') { res.writeHead(204, headers); return res.end(); }
    if (!url.pathname.startsWith('/dev/') && !(req.method === 'GET' ? readLimit : writeLimit)(client)) return json(res, 429, { error: { code: 'RATE_LIMITED' } }, headers);
    try {
      json(res, 200, await route(req, url), headers);
    } catch (error) {
      if (error instanceof ApiError || error?.name === 'ProtocolError') return json(res, error.status ?? 400, { error: { code: error.code } }, headers);
      if (error?.dev) return json(res, 400, { error: { code: 'DEV_RPC', message: String(error.message).slice(0, 300) } }, headers);
      log('error', { path: url.pathname, message: String(error?.message ?? error).slice(0, 300) });
      json(res, 502, { error: { code: 'UPSTREAM_UNAVAILABLE' } }, headers);
    }
  });
  return server;
}

export { epochOf };
