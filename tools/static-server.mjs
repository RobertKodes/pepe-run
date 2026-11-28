import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { posix } from './common.mjs';
import { createHash } from 'node:crypto';
import { publicOutputs, regularFile } from './site-graph.mjs';

const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm',
};

function forbidden(path) {
  const parts = posix(path).split('/');
  return parts.some((part) => part.startsWith('.') || part === 'node_modules') ||
    parts.some((part, i) => part === 'test' && parts[i + 1] === 'scratch') ||
    /\.(?:db|sqlite3?)(?:-(?:wal|shm|journal))?$/i.test(path);
}

export async function createStaticHandler(directory) {
  const root = await realpath(directory);
  const manifest = (await readFile(join(root, 'SHA256SUMS'), 'utf8')).trimEnd().split('\n');
  if (manifest.length !== publicOutputs.length) throw new Error('Rebuild the public site');
  for (const [index, file] of publicOutputs.entries()) {
    const hash = createHash('sha256').update(await regularFile(root, file)).digest('hex');
    if (manifest[index] !== `${hash}  ${file}`) throw new Error(`Invalid built resource: ${file}`);
  }
  const pages = ['/index.html', '/web/index.html'];
  const policies = new Map(await Promise.all(pages.map(async path => {
    const html = await readFile(join(root, '.' + path), 'utf8');
    const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
    if (!policy) throw new Error('Missing site CSP');
    return [path, policy + "; frame-ancestors 'none'"];
  })));
  const allowed = new Set(publicOutputs.map(path => '/' + path));
  async function localFile(path) {
    const actual = await realpath(path);
    const rel = relative(root, actual);
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel) || forbidden(rel)) {
      throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN' });
    }
    return { path: actual, info: await stat(actual) };
  }
  return async (req, res) => {
    function reply(status, message, headers = {}) {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
      res.end(req.method === 'HEAD' ? undefined : `${message}\n`);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-cache');
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, 'Method not allowed', { Allow: 'GET, HEAD' });
    const [rawPath] = req.url.split('?');
    let pathname;
    try { pathname = decodeURIComponent(rawPath); } catch { return reply(400, 'Malformed URL'); }
    if (!pathname.startsWith('/') || pathname.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(pathname)) {
      return reply(400, 'Invalid path');
    }
    if (forbidden(pathname.slice(1))) return reply(403, 'Forbidden');
    if (pathname === '/web') return reply(308, 'Directory redirect', { Location: '/web/' });
    if (pathname.endsWith('/')) pathname += 'index.html';
    if (!allowed.has(pathname)) return reply(404, 'Not found');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (policies.has(pathname)) res.setHeader('Content-Security-Policy', policies.get(pathname));
    try {
      const file = await localFile(resolve(root, '.' + pathname));
      if (!file.info.isFile() || file.path !== join(root, pathname)) return reply(404, 'Not found');
      const size = file.info.size;
      let start = 0, end = size - 1, status = 200;
      if (req.headers.range && req.method === 'GET') {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (match && (match[1] || match[2])) {
          if (match[1]) {
            start = Number(match[1]);
            end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
          } else start = Math.max(0, size - Number(match[2]));
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
            return reply(416, 'Range not satisfiable', { 'Content-Range': `bytes */${size}` });
          }
          status = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
        }
      }
      res.writeHead(status, {
        'Content-Type': types[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': Math.max(0, end - start + 1), 'Accept-Ranges': 'bytes',
      });
      if (req.method === 'HEAD' || size === 0) return res.end();
      await pipeline(createReadStream(file.path, { start, end }), res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (error.code === 'FORBIDDEN') reply(403, 'Forbidden');
      else if (['ENOENT', 'ENOTDIR'].includes(error.code)) reply(404, 'Not found');
      else reply(500, 'Unable to read file');
    }
  };
}
