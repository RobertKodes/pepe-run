import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { WebSocketServer, WebSocket } from './vendor/ws-8.23.1/wrapper.mjs';
import { createApi, MAX_BODY_BYTES, WS_PROTOCOL } from './index.mjs';
import { fail } from './errors.mjs';

// No URL/body/header logging. A reverse proxy must independently suppress credentials and query
// strings in its access logs. Forwarded headers are never used for rate-limit identities.
export function sendBounded(ws, value, maxBufferedBytes) {
  const body = JSON.stringify(value), size = Buffer.byteLength(body);
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (size + ws.bufferedAmount > maxBufferedBytes) { ws.close(1013, 'BACKPRESSURE'); return false; }
  ws.send(body, { compress: false }, error => { if (error) ws.terminate(); }); return true;
}
function duplicates(req) {
  const seen = new Set();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = req.rawHeaders[i].toLowerCase(); if (seen.has(k)) return true; seen.add(k);
  }
  return false;
}

/** Real HTTP(S) and RFC 6455 server. Supply TLS for a public bind, or use loopback behind a trusted
 * TLS ingress. Default CLI is loopback and free-play only; it reads no machine configuration.
 */
export function createApiServer({ api = createApi(), tls, clientIdentity = req => req.socket.remoteAddress } = {}) {
  const cfg = api.config, sockets = new Set(), clientConnections = new Map(), webSockets = new Map();
  let stopping = false;
  const server = (tls ? httpsServer : httpServer)({ ...(tls ?? {}), maxHeaderSize: 8192, requestTimeout: cfg.requestTimeoutMs,
    headersTimeout: cfg.requestTimeoutMs, keepAliveTimeout: cfg.requestTimeoutMs, connectionsCheckingInterval: Math.min(1000, cfg.requestTimeoutMs),
    insecureHTTPParser: false });
  server.maxHeadersCount = 32;
  server.maxRequestsPerSocket = 1000;
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_BODY_BYTES,
    maxFragments: 16, maxBufferedChunks: 16, autoPong: false, allowSynchronousEvents: false, closeTimeout: 1000,
    handleProtocols: protocols => protocols.size === 1 && protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false });
  server.on('connection', socket => {
    const id = socket.remoteAddress, count = clientConnections.get(id) ?? 0;
    if (stopping || sockets.size >= cfg.maxConnections || count >= cfg.maxClientConnections) { socket.destroy(); return; }
    sockets.add(socket); clientConnections.set(id, count + 1);
    // The application deadline can send its sanitized response before the idle TCP fallback fires.
    socket.setTimeout(cfg.requestTimeoutMs + 1000, () => socket.destroy());
    socket.on('error', () => {});
    socket.once('close', () => { sockets.delete(socket); const n = (clientConnections.get(id) ?? 1) - 1;
      if (n) clientConnections.set(id, n); else clientConnections.delete(id); });
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  server.on('request', async (req, res) => {
    let lease, deadline, responded = false;
    const abort = new AbortController();
    const reply = (out, close = false) => {
      if (responded || res.destroyed) return; responded = true;
      res.writeHead(out.status, { ...out.headers, ...(close ? { connection: 'close' } : {}) }); res.end(out.status === 204 ? undefined : out.body);
      if (close) res.once('finish', () => req.socket.destroy());
    };
    req.once('aborted', () => abort.abort());
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      const input = { method: req.method, path: req.url, headers: req.headers, clientId: clientIdentity(req), signal: abort.signal };
      lease = api.begin(input); // quota/concurrency BEFORE body buffering, parsing or signature recovery
      if (duplicates(req)) fail('INVALID_ARGUMENT');
      if (req.headers.expect) fail('INVALID_ARGUMENT');
      if (req.headers['content-length'] && Number(req.headers['content-length']) > MAX_BODY_BYTES) fail('PAYLOAD_TOO_LARGE');
      deadline = setTimeout(() => { abort.abort(); reply(api.errorReply({ code: 'UNAVAILABLE' }), true); }, cfg.requestTimeoutMs);
      deadline.unref();
      const chunks = []; let bytes = 0;
      await new Promise((resolve, reject) => {
        const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', error); abort.signal.removeEventListener('abort', cancelled); };
        const error = e => { cleanup(); req.pause(); reject(e); };
        const cancelled = () => error({ code: 'UNAVAILABLE' });
        const end = () => { cleanup(); resolve(); };
        const data = chunk => {
          bytes += chunk.length;
          if (bytes > MAX_BODY_BYTES) { error({ code: 'PAYLOAD_TOO_LARGE' }); return; }
          chunks.push(chunk);
        };
        req.on('data', data); req.once('end', end); req.once('error', error);
        abort.signal.addEventListener('abort', cancelled, { once: true });
        if (abort.signal.aborted) cancelled();
      });
      if (abort.signal.aborted) return;
      input.body = Buffer.concat(chunks, bytes);
      const held = lease; lease = null; // handler retains quota until actual adapter work completes
      reply(await api.handle(input, held));
    } catch (e) { reply(api.errorReply(e), true); }
    finally { clearTimeout(deadline); lease?.release(); }
  });
  // Refuse Expect without admitting an unmetered body or sending 100 Continue.
  server.on('checkContinue', (req, res) => { res.writeHead(417, { connection: 'close' }).end(); req.socket.destroySoon(); });
  server.on('checkExpectation', (req, res) => { res.writeHead(417, { connection: 'close' }).end(); req.socket.destroySoon(); });
  server.on('upgrade', (req, socket, head) => {
    let c;
    const refuse = e => {
      if (c) void api.closeConnection(c);
      const out = api.errorReply(e);
      socket.end(`HTTP/1.1 ${out.status} Rejected\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(out.body)}\r\n\r\n${out.body}`);
    };
    try {
      if (stopping || duplicates(req) || req.method !== 'GET' || req.headers['transfer-encoding'] ||
        req.headers['content-length'] && req.headers['content-length'] !== '0' || req.headers['sec-websocket-version'] !== '13') fail('INVALID_ARGUMENT');
      c = api.upgrade({ path: req.url, headers: req.headers, clientId: clientIdentity(req) });
      socket.once('close', () => { void api.closeConnection(c); });
      wss.handleUpgrade(req, socket, head, ws => {
        socket.setTimeout(0);
        webSockets.set(ws, c); c.closeTransport = () => ws.close(1008, 'SESSION_EXPIRED');
        let alive = true;
        let authTimer;
        c.requireAuthTransport = () => {
          clearTimeout(authTimer);
          authTimer = setTimeout(() => { if (!c.authenticated) ws.close(1008, 'AUTH_TIMEOUT'); }, cfg.authTimeoutMs); authTimer.unref();
        };
        c.requireAuthTransport();
        const heartbeat = setInterval(() => {
          if (!alive || ws.bufferedAmount > cfg.maxBufferedBytes) { ws.terminate(); return; }
          alive = false; if (ws.readyState === WebSocket.OPEN) ws.ping();
        }, cfg.heartbeatMs); heartbeat.unref();
        const control = () => { try { api.control(c); return true; } catch { ws.close(1008, 'RATE_LIMITED'); return false; } };
        ws.on('pong', () => { if (control()) alive = true; });
        ws.on('ping', data => { if (control() && ws.readyState === WebSocket.OPEN && ws.bufferedAmount + data.length <= cfg.maxBufferedBytes) ws.pong(data); });
        ws.on('message', async (data, binary) => {
          if (binary) { ws.close(1003, 'TEXT_REQUIRED'); return; }
          const response = await api.message(c, data);
          sendBounded(ws, response, cfg.maxBufferedBytes);
          if (response.error && ['UNAUTHENTICATED', 'EXPIRED', 'CSRF_INVALID', 'WALLET_MISMATCH', 'BAD_JSON', 'PAYLOAD_TOO_LARGE', 'RATE_LIMITED', 'CAPACITY', 'BACKPRESSURE', 'PAID_DISABLED'].includes(response.error.code)) ws.close(1008, response.error.code);
        });
        ws.on('error', () => { ws.terminate(); });
        ws.once('close', () => { clearTimeout(authTimer); clearInterval(heartbeat); webSockets.delete(ws); void api.closeConnection(c); });
      });
    } catch (e) { refuse(e); }
  });
  const maintenance = setInterval(() => api.cleanup(), Math.min(1000, cfg.heartbeatMs)); maintenance.unref();
  return Object.freeze({ server, api,
    listen({ host = '127.0.0.1', port = 0 } = {}) {
      if (!tls && !['127.0.0.1', '::1', 'localhost'].includes(host)) fail('INVALID_ARGUMENT');
      return new Promise((resolve, reject) => {
        const failed = e => { server.off('listening', ready); reject(e); };
        const ready = () => { server.off('error', failed); resolve(server.address()); };
        server.once('error', failed); server.once('listening', ready); server.listen(port, host);
      });
    },
    async close() {
      stopping = true; clearInterval(maintenance);
      for (const ws of webSockets.keys()) ws.terminate();
      for (const socket of sockets) socket.destroy();
      await api.close();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      wss.close();
    },
  });
}
