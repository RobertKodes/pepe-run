import { createHash } from 'node:crypto';
const site = 'https://peperun.imd.site';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function checkPublication(manifest) {
  const hashes = new Map(manifest.toString().trim().split('\n').map(line => line.split('  ').reverse()));
  const paths = ['/', '/SHA256SUMS', '/web/js/main.mjs'];
  async function compare(path, expected) {
    const url = site + path;
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
      const chunks = [];
      let length = 0;
      for await (const chunk of res.body ?? []) {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) return { path, httpStatus: res.status, match: false, error: 'Response exceeds 2 MiB' };
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const digest = sha256(body);
      const result = { path, httpStatus: res.status, bytes: length, sha256: digest, match: res.status === 200 && digest === expected };
      if (path === '/' && res.status !== 200) {
        result.title = (/<title>([^<]{1,100})<\/title>/i.exec(body.toString()) ?? [])[1] ?? null;
      }
      return result;
    } catch (error) {
      return { path, match: false, error: String(error.cause?.code ?? error.name) };
    }
  }
  const resources = await Promise.all(paths.map(path => compare(path,
    path === '/SHA256SUMS' ? sha256(manifest) : hashes.get(path === '/' ? 'index.html' : path.slice(1)))));
  // The remote manifest alone cannot establish the bytes actually served.
  if (resources.every(item => item.match)) {
    const files = [...hashes].filter(([file]) => file !== 'web/js/main.mjs');
    for (let start = 0; start < files.length; start += 6) {
      const batch = files.slice(start, start + 6);
      resources.push(...await Promise.all(batch.map(([file, digest]) => compare('/' + file, digest))));
    }
  }
  const status = resources.every(r => r.match) ? 'PASS'
    : resources.some(r => r.httpStatus !== undefined && !r.match) ? 'FAIL' : 'NOT TESTED';
  return { url: site + '/', checkedAt: new Date().toISOString(), status, resources };
}
