// Evidence-envelope attacks on the bounded readers and the page builder (no network: synthetic Response streams).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readBounded } from '../../../services/verifier/transport.mjs';
import { paginate, validateManifest, MAX_PAGE_RESPONSE_BYTES } from '../../../services/verifier/evidence-pages.mjs';
import { keccakText } from '../../../backend/protocol/index.mjs';

const code = c => e => { assert.equal(e.code, c, e.stack); return true; };
test('declared oversize response refused before reading', async () => {
  const r = new Response('x', { headers: { 'content-length': String(64 * 2 ** 20) } });
  await assert.rejects(readBounded(r, MAX_PAGE_RESPONSE_BYTES), code('RESPONSE_TOO_LARGE'));
});
test('endless chunked stream is cut at the ceiling, not buffered', async () => {
  let pulled = 0; const chunk = new Uint8Array(64 * 1024);
  const body = new ReadableStream({ pull(c) { pulled += chunk.length; c.enqueue(chunk); } });
  await assert.rejects(readBounded(new Response(body), MAX_PAGE_RESPONSE_BYTES), code('RESPONSE_TOO_LARGE'));
  assert.ok(pulled <= MAX_PAGE_RESPONSE_BYTES + 3 * chunk.length, 'read stopped near the ceiling: ' + pulled);
});
test('a single evidence item larger than a page is refused by the page builder', () => {
  const sid = keccakText('envelope');
  const doc = { sessionId: sid, events: [{ seq: 1, blob: 'z'.repeat(MAX_PAGE_RESPONSE_BYTES + 1) }, { seq: 2 }] };
  assert.throws(() => paginate('witness', doc, sid), e => ['EVIDENCE_TOO_LARGE', 'EVIDENCE_SHAPE'].includes(e.code));
});
test('a manifest whose root does not match its body (digest equivocation in transit) is refused', () => {
  const sid = keccakText('envelope2');
  assert.throws(() => validateManifest({ manifestRoot: keccakText('other'), manifest: { version: 1, kind: 'witness', sessionId: sid } }, { kind: 'witness', sessionId: sid, domain: { chainId: 1, ledger: '0x' + '5a'.repeat(20) } }), code('EVIDENCE_MANIFEST_INVALID'));
});
