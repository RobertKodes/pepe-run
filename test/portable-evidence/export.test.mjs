// FIXTURE evidence: local SQLite files, fixture wallet keys, fixture chain/ledger/journal addresses and block hashes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { deriveSeed } from '../../backend/protocol/hashing.mjs';
import { createPaidRun, stepRun } from '../../game/engine.mjs';
import { RULES_HASH } from '../../backend/protocol/portable-inputs.mjs';
import { PortableInputStore, verifyExport, exportText, LIMITS, MAX_EXPORT_BYTES, OPERATOR_DEPENDENCIES } from '../../backend/store/portable-inputs.mjs';
import { DOMAIN, makeRun, openStore, tempPath, playWindows, sealRun, keyOf, cleanupScratch } from './fixture.mjs';

after(cleanupScratch);

const FORBIDDEN = ['seedKeyRef', 'seedCiphertext', 'ciphertext', 'keyRef', 'privateKey', 'credential', 'secret', 'authorization'];
const keysOf = (v, out = new Set()) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysOf(x, out); } return out; };

test('export carries chain/ledger, purchased entry, limits, signed prefix and terminal evidence; verifies offline', () => {
  const path = tempPath(), store = openStore(path), run = makeRun({ sku: 'royal' });
  const receipts = playWindows(store, run);
  assert.equal(receipts.length, 3);
  assert.throws(() => store.exportRecord('7'), { code: 'NOT_SEALED' });
  const sealed = sealRun(store, run);
  const doc = store.exportRecord('7');
  assert.deepEqual(doc.chain, { chainId: 1, ledger: DOMAIN.ledger, journal: DOMAIN.journal });
  assert.equal(doc.entry.rulesHash, RULES_HASH);
  assert.equal(doc.entry.rulesVersion, 'peperun-physics/2');
  assert.deepEqual({ sku: doc.entry.purchase.sku, priceImd: doc.entry.purchase.priceImd, royal: doc.entry.purchase.royal }, { sku: 'royal', priceImd: '10', royal: true });
  assert.deepEqual(doc.limits, LIMITS);
  assert.deepEqual(doc.prefix.windows.map(w => w.receipt), receipts.map(r => r.receipt));
  assert.equal(doc.terminal.terminalPrefix, sealed.terminalPrefix);
  assert.equal(doc.opening, null);
  assert.deepEqual(doc.dependencies, OPERATOR_DEPENDENCIES);
  const v = verifyExport(structuredClone(doc), DOMAIN);
  assert.deepEqual(Buffer.from(v.masks), Buffer.from(run.masks));
  assert.equal(v.opening, 'withheld');
  assert.equal(v.royal, true);
  for (const k of FORBIDDEN) assert.ok(!keysOf(doc).has(k), k);
  store.close();
});

test('any edit after export breaks the export hash; a wrong domain is refused', () => {
  const store = openStore(tempPath()), run = makeRun();
  playWindows(store, run); sealRun(store, run);
  const doc = store.exportRecord('7');
  const variants = [
    d => { d.prefix.windows[1].packedMasks = d.prefix.windows[1].packedMasks.replace(/.$/, c => c === '0' ? '1' : '0'); },
    d => { d.entry.purchase.priceImd = '0'; },
    d => { d.terminal.finalTick -= 1; },
    d => { d.prefix.windows.splice(1, 1); },
    d => { d.opening = { nonce: run.nonce, seedSecret: '0x' + '5'.repeat(64) }; },
  ];
  for (const change of variants) { const d = structuredClone(doc); change(d); assert.throws(() => verifyExport(d, DOMAIN), { code: 'EXPORT_HASH_MISMATCH' }); }
  assert.throws(() => verifyExport(doc, { ...DOMAIN, ledger: '0x' + '9'.repeat(40) }), { code: 'EVIDENCE_DOMAIN_MISMATCH' });
  assert.throws(() => verifyExport({ ...doc, chain: { ...doc.chain, chainId: 11155111 } }), { code: 'EXPORT_HASH_MISMATCH' });
  store.close();
});

test('semantic refusal even when a forger recomputes the export hash', async () => {
  const { keccak256 } = await import('../../backend/protocol/hashing.mjs');
  const store = openStore(tempPath()), run = makeRun();
  playWindows(store, run); sealRun(store, run);
  const doc = store.exportRecord('7');
  const reseal = d => { const { exportHash, ...b } = d; void exportHash; return { ...b, exportHash: keccak256(new TextEncoder().encode(exportText(b))) }; };
  assert.equal(verifyExport(reseal(structuredClone(doc)), DOMAIN).finalTick, 1500);
  const cases = [
    [d => { d.prefix.windows[1].packedMasks = '0x' + '00'.repeat(150); }, 'INVALID_SIGNATURE'],
    [d => { d.entry.purchase.priceImd = '0'; }, 'INVALID_PURCHASE'],
    [d => { d.entry.purchase.sku = 'skin'; }, 'INVALID_PURCHASE'],
    [d => { d.terminal.finalTick -= 1; }, 'INVALID_SIGNATURE'],
    [d => { d.prefix.windows.splice(1, 1); }, null],
    [d => { d.prefix.windows[0].receipt = d.prefix.windows[1].receipt; }, 'RECEIPT_MISMATCH'],
    [d => { d.entry.wallet = '0x' + '3'.repeat(40); }, 'INVALID_SIGNATURE'],
    [d => { d.limits.maxWindows = 1e6; }, 'EXPORT_INVALID'],
    [d => { d.chain.journal = '0x' + '4'.repeat(40); }, 'INVALID_SIGNATURE'],
    [d => { d.opening = { nonce: run.nonce, seedSecret: '0x' + '5'.repeat(64) }; }, 'COMMITMENT_MISMATCH'],
    [d => { d.prefix.windows[2].observedAt += 120; }, null],
  ];
  for (const [change, code] of cases) {
    const d = structuredClone(doc); change(d);
    assert.throws(() => verifyExport(reseal(d), { chainId: 1 }), code ? { code } : undefined, String(change));
  }
  store.close();
});

test('live course seed is protected: no opening before the terminal seal, and only the matching opening', () => {
  const store = openStore(tempPath()), run = makeRun();
  playWindows(store, run, 0, 2);
  assert.throws(() => store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret }), { code: 'NOT_SEALED' });
  playWindows(store, run, 2); sealRun(store, run);
  assert.throws(() => store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: '0x' + '6'.repeat(64) }), { code: 'COMMITMENT_MISMATCH' });
  assert.throws(() => store.releaseOpening({ entryId: '7', nonce: String(BigInt(run.nonce) + 1n), seedSecret: run.seedSecret }), { code: 'COMMITMENT_MISMATCH' });
  assert.equal(store.version('7'), 1);
  const first = store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret });
  assert.deepEqual(store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret }), first); // idempotent
  assert.equal(store.version('7'), 2);
  const doc = store.exportRecord('7'), v = verifyExport(doc, DOMAIN);
  assert.equal(v.opening, 'verified');
  // The opening plus a finalized seed block hash (any RPC; FIXTURE hash here) gives the physics/2 seed; replay is deterministic.
  const ev = { ledger: DOMAIN.ledger, wallet: run.wallet, nonce: run.nonce, entryId: '7', entryBlock: '100', seedBlockNumber: '102',
    seedBlockHash: '0x' + 'ab'.repeat(32), seedSecret: doc.opening.seedSecret, seedCommitment: doc.entry.seedCommitment, finalized: true };
  const { seed } = deriveSeed(ev);
  const replay = () => { let s = createPaidRun(seed, v.royal); for (const m of v.masks) { if (!s.alive) break; s = stepRun(s, m); } return s; };
  const a = replay(), b = replay();
  assert.equal(a.tick, b.tick); assert.deepEqual(a, b);
  store.close();
});

test('idempotent resume: duplicate windows return the same receipt, conflicts and gaps are refused, acks never rewind', () => {
  const store = openStore(tempPath()), run = makeRun({ sizes: Array(10).fill(120) });
  const receipts = playWindows(store, run, 0, 6);
  const { sign, ...w3 } = run.windows[3];
  assert.deepEqual(store.appendWindow({ ...w3, signature: sign(receipts[2].prefix) }), receipts[3]);
  assert.throws(() => store.appendWindow({ ...w3, observedBlock: w3.observedBlock + 1, signature: sign(receipts[2].prefix) }), { code: 'JOURNAL_CONFLICT' });
  const { sign: s8, ...w8 } = run.windows[8];
  assert.throws(() => store.appendWindow({ ...w8, signature: s8(receipts[5].prefix) }), { code: 'WINDOW_ORDER' });
  const { sign: s6, ...w6 } = run.windows[6];
  assert.throws(() => store.appendWindow({ ...w6, signature: s6(receipts[4].prefix) }), { code: 'INVALID_SIGNATURE' }); // signed over the wrong prefix
  assert.throws(() => store.appendWindow({ ...w6, observedAt: w6.observedAt + 60, signature: s6(receipts[5].prefix) }), { code: 'WINDOW_TIMING' });
  assert.throws(() => store.begin({ ...run.begin, startTime: run.begin.startTime + 1 }), { code: 'JOURNAL_CONFLICT' });
  assert.equal(store.begin(run.begin).created, false);
  // interrupted hand-off: the client held up to window 1, asks again twice, and gets identical pages
  const p1 = store.receipts('7', run.wallet, 1, 2), p2 = store.receipts('7', run.wallet, 1, 2);
  assert.deepEqual(p1, p2); assert.deepEqual(p1.items.map(r => r.number), [2, 3]); assert.equal(p1.more, true); assert.equal(p1.seal, null);
  assert.equal(store.acknowledge('7', run.wallet, 4), 4);
  assert.equal(store.acknowledge('7', run.wallet, 2), 4);
  assert.throws(() => store.acknowledge('7', run.wallet, 9), { code: 'INVALID_ARGUMENT' });
  playWindows(store, run, 6); sealRun(store, run);
  assert.deepEqual(sealRun(store, run), store.receipts('7', run.wallet, 9).seal); // duplicate seal is idempotent
  const { sign: s9, ...w9 } = run.windows[9];
  assert.equal(store.appendWindow({ ...w9, signature: s9(store.receipts('7', run.wallet, 7, 1).items[0].prefix) }).number, 9);
  store.close();
});

test('other sessions and private records stay private', () => {
  const store = openStore(tempPath()), a = makeRun({ entryId: '7' }), b = makeRun({ entryId: '8', key: keyOf(0xb0b), salt: 9 });
  playWindows(store, a); playWindows(store, b, 0, 1);
  assert.throws(() => store.receipts('8', a.wallet), { code: 'NOT_FOUND' });
  assert.throws(() => store.receipts('9', a.wallet), { code: 'NOT_FOUND' });
  assert.throws(() => store.acknowledge('8', a.wallet, 0), { code: 'NOT_FOUND' });
  assert.throws(() => store.exportRecord('8'), { code: 'NOT_SEALED' });
  // b's wallet cannot sign into a's entry
  const forged = makeRun({ entryId: '8', key: keyOf(0xa11ce), salt: 9 }).windows[1];
  const { sign: fs, ...fw } = forged;
  assert.throws(() => store.appendWindow({ ...fw, signature: fs(store.receipts('8', b.wallet).items[0].prefix) }), { code: 'INVALID_SIGNATURE' });
  assert.throws(() => openStore(':memory:'), { code: 'DURABLE_PATH_REQUIRED' });
  assert.throws(() => store.begin({ ...makeRun({ entryId: '12' }).begin, purchase: { ...a.begin.purchase, priceImd: '0' } }), { code: 'INVALID_PURCHASE' });
  assert.throws(() => store.begin({ ...makeRun({ entryId: '12' }).begin, purchase: { ...a.begin.purchase, sku: 'free' } }), { code: 'INVALID_PURCHASE' });
  store.close();
});

test('process restart: a run interrupted mid-play resumes in a new process and the export is retrievable from SQLite alone', () => {
  const path = tempPath(), run = makeRun({ sizes: [300, 300, 300, 300] });
  let store = openStore(path);
  const before = playWindows(store, run, 0, 2);
  store.close(); // crash point: the in-memory state is gone
  store = openStore(path);
  assert.deepEqual(store.receipts('7', run.wallet).items, before);
  playWindows(store, run, 2); sealRun(store, run);
  store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret });
  const expected = store.exportRecord('7'); store.close();
  const worker = fileURLToPath(new URL('./restart-worker.mjs', import.meta.url));
  const out = JSON.parse(execFileSync(process.execPath, [worker, path, '7'], { encoding: 'utf8' }));
  assert.deepEqual(out.document, expected);
  assert.equal(out.verified.opening, 'verified');
  assert.equal(out.verified.finalTick, 1200);
  // the file is plain SQLite: the same tables are readable without this module
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_windows WHERE entry_id=?').get('7').n, 4);
  } finally {
    db.close();
  }
  assert.throws(() => new PortableInputStore(path, { chainId: 1, journal: DOMAIN.journal, ledger: '0x' + '9'.repeat(40) }), { code: 'DOMAIN_MISMATCH' });
});

test('bounds: a maximal two-hour run with 3600-tick windows stays under the export ceiling', () => {
  const store = openStore(tempPath()), run = makeRun({ sizes: Array(120).fill(3600) });
  playWindows(store, run); sealRun(store, run);
  const doc = store.exportRecord('7'), bytes = Buffer.byteLength(exportText(doc));
  assert.ok(bytes < MAX_EXPORT_BYTES, String(bytes));
  assert.equal(verifyExport(doc, DOMAIN).finalTick, 432000);
  console.log(`# measurement: 120 windows x 3600 ticks -> export ${bytes} bytes (ceiling ${MAX_EXPORT_BYTES})`);
  const { sign, ...extra } = makeRun({ sizes: Array(121).fill(3600) }).windows[120];
  assert.throws(() => store.appendWindow({ ...extra, signature: sign('0x' + '0'.repeat(64)) }), e => ['ENTRY_SEALED', 'WINDOW_BOUNDS', 'INVALID_ARGUMENT'].includes(e.code));
  store.close();
});
