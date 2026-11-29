#!/usr/bin/env node
// Validates docs/review/e5-release/report.json and its cited hashes. --release exits nonzero while a release gate holds.
import fs from 'node:fs'; import crypto from 'node:crypto';
const J = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const H = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const errs = []; const ok = (c, m) => { if (!c) errs.push(m); };
const r = J('docs/review/e5-release/report.json');
const ledger = J('docs/review/ledger/ledger.json');
ok(r.schema === 'peperun.e5-release-matrix/1', 'schema');
for (const [p, h] of Object.entries(r.hashes || {})) {
  if (p === 'docs/review/e5-release/report.json') continue;
  ok(fs.existsSync(p) && H(p) === h, `cited hash mismatch: ${p}`);
}
for (const [k, file, key] of [['e5-contracts','docs/review/e5-contracts/report.json','hashes'],['e5-game','docs/review/e5-game/report.json','sourceHashes'],['e5-services','docs/review/e5-services/report.json','sourceHashes'],['e5-mainnet','docs/review/e5-mainnet/report.json','sha256']]) {
  const drift = [];
  for (const [p, v] of Object.entries(J(file)[key])) { const h = typeof v === 'string' ? v : (v.sha256 || v.hash); if (!fs.existsSync(p) || H(p) !== h) drift.push(p); }
  if (drift.length) { ok(r.gates.launch.status === 'hold', `${k} drift without launch hold`); console.log(`drift ${k}: ${drift.join(', ')} (launch held)`); }
}
ok(ledger.rows.length === 59 && r.findings.length === 59, 'must reconcile 59 ledger IDs');
for (const row of ledger.rows) {
  const f = r.findings.find(x => x.id === row.id);
  ok(f, `missing ${row.id}`);
  if (f && row.status !== 'fixed') ok(f.releaseStatus !== 'fixed', `${row.id} ${row.status} converted to fixed`);
}
const st = id => r.findings.find(x => x.id === id)?.releaseStatus;
for (const g of ['launch', 'paid']) {
  ok(['pass', 'hold'].includes(r.gates?.[g]?.status), `gates.${g} status`);
  if (st('F-01') !== 'fixed' || st('F-02') !== 'fixed') ok(r.gates[g].status === 'hold', `gates.${g} passed with F-01/F-02 open`);
  if (Object.values(r.approvals).some(v => v !== 'approved')) ok(r.gates[g].status === 'hold', `gates.${g} passed without approvals`);
}
if (r.publication.status !== 'verified') ok(r.gates.launch.status === 'hold', 'launch passed without publication');
else ok(r.publication.comparedFiles === 71, 'publication must compare 71 files');
const p = r.preserved;
ok(p.rules === 'peperun-physics/2' && p.skins === 20 && p.pricesIMD.game === 1 && p.pricesIMD.skin === 5 && p.pricesIMD.royal === 10, 'preserved rules/skins/prices');
ok(p.split.jackpot === 50 && p.split.sink === 25 && p.split.developer === 25 && p.split.immutable, 'split 50/25/25');
ok(p.sink === '0x000000000000000000000000000000000000dEaD' && p.developer === '0x83027AD9d0D5374335086c539dADD1db983441B0', 'recipients');
ok(p.paidAdmission === 'closed', 'paid admission closed');
ok(r.allocations.contracts.allocated === 2 && r.allocations.website.allocated === 1, 'allocations');
if (r.gates.launch.status === 'hold') ok(r.deploymentOrder.status === 'withheld' && r.deploymentOrder.holdReasons.length > 0, 'order must be withheld with reasons');
ok(fs.existsSync('docs/review/e5-release/handoff.md') && fs.existsSync('docs/review/e5-release/checks.json'), 'handoff.md and checks.json present');
if (errs.length) { console.error('FAIL\n' + errs.join('\n')); process.exit(1); }
console.log(`report valid: ${r.findings.length} IDs, ${Object.keys(r.hashes).length} cited hashes match; gates launch=${r.gates.launch.status} paid=${r.gates.paid.status}`);
if (process.argv.includes('--release')) {
  const held = ['launch', 'paid'].filter(g => r.gates[g].status !== 'pass');
  if (held.length) { for (const g of held) console.error(`gates.${g} HOLD: ${r.gates[g].reasons.join('; ')}`); process.exit(2); }
  console.log('release gates pass');
}
