// system-retest checker: validates report.json/report.md and RE-RUNS the executable attacks in test/audit-system/attacks.
// Exit 0 means the review is delivered and every recorded attack reproduces. It never means paid play is eligible.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const root = new URL('../../../', import.meta.url);
const here = p => new URL(p, import.meta.url);
const sha = p => createHash('sha256').update(readFileSync(new URL(p, root))).digest('hex');
const errs = [], err = m => errs.push(m);
const r = JSON.parse(readFileSync(here('report.json'), 'utf8'));
for (const k of ['verdict', 'reviewer', 'pinnedSources', 'attacks', 'findings', 'gateMatrix', 'missingInputs', 'lanes', 'capacityLimits', 'untested', 'scoreSecurityChallenge', 'priorReview'])
  if (r[k] == null) err('missing ' + k);
if (r.verdict !== 'NOT_ELIGIBLE_FOR_PAID_PLAY') err('verdict must not certify paid play');
if (r.paidRelease !== false) err('paidRelease must stay false while blockers remain');
if (!/CONFLICT/.test(r.reviewer?.authorship ?? '')) err('reviewer authorship conflict not recorded');
for (const g of ['Sepolia', 'legal', 'devices', 'signer', 'paidRelease']) if (!JSON.stringify(r.gateMatrix).includes(g)) err('gate missing ' + g);
for (const p of [r.priorReview?.json, r.priorReview?.md, r.priorReview?.legacySourceProofs]) if (!p || !existsSync(new URL(p, root))) err('prior review not preserved: ' + p);
if (!existsSync(here('report.md'))) err('report.md missing');
else { const md = readFileSync(here('report.md'), 'utf8'); for (const f of r.findings) if (!md.includes(f.id)) err('report.md lacks ' + f.id); }
// Pinned hashes: must be filled; drift is reported (re-audit needed) but does not make the delivered review invalid.
for (const [p, h] of Object.entries(r.pinnedSources)) {
  if (!/^[0-9a-f]{64}$/.test(h)) { err('unpinned ' + p); continue; }
  let cur; try { cur = sha(p); } catch { cur = 'absent'; }
  if (cur !== h) console.log(`DRIFT ${p}: pinned ${h.slice(0, 12)} now ${cur.slice(0, 12)} (re-audit needed)`);
}
const ids = new Set(r.attacks.map(a => a.id));
for (const f of r.findings) {
  if (!['open', 'fixed', 'partially-fixed'].includes(f.status)) err(f.id + ' bad status');
  if (!f.evidence || !f.residualTrust || !Array.isArray(f.affected) || !f.affected.length) err(f.id + ' lacks evidence/affected/residualTrust');
  for (const p of f.affected ?? []) if (!(p in r.pinnedSources)) err(f.id + ' affected path not pinned: ' + p);
  for (const a of (f.evidence.match(/A\d\d/g) ?? [])) if (!ids.has(a)) err(f.id + ' cites unknown attack ' + a);
}
if (!r.findings.some(f => f.id === 'SR-01' && f.status === 'open')) err('collusion (SR-01) must stay open without an on-chain validity check');
// Re-run the attacks.
const dir = new URL('test/audit-system/attacks/', root);
const files = readdirSync(dir).filter(f => f.endsWith('.test.mjs')).sort().map(f => 'test/audit-system/attacks/' + f);
for (const a of r.attacks) if (!files.includes('test/audit-system/attacks/' + a.test)) err(a.id + ' test file missing: ' + a.test);
const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1', ...files], { cwd: new URL('.', root).pathname, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 540_000 });
const out = (run.stdout ?? '') + (run.stderr ?? '');
const passed = new Set(), failed = [];
for (const line of out.split('\n')) {
  let m = /^ok \d+ - (.*)$/.exec(line); if (m) passed.add(m[1].trim());
  m = /^not ok \d+ - (.*)$/.exec(line); if (m) failed.push(m[1].trim());
}
for (const t of failed) err('attack FAILED: ' + t);
for (const a of r.attacks) { const ok = passed.has(a.name); console.log(`${ok ? 'ok  ' : 'FAIL'} ${a.id} ${a.status} :: ${a.name}`); if (!ok) err(a.id + ' did not reproduce'); }
if (run.status !== 0) err('attack runner exit ' + run.status + (run.error ? ' ' + run.error.message : ''));
console.log(`attacks: ${passed.size} passed, ${failed.length} failed`);
// Prior source-text proofs are kept for history only; they are informational.
try { const { run: legacy } = await import('../../../test/audit-system/legacy-proofs.mjs'); const l = legacy(); console.log(`legacy source proofs (informational): ${l.filter(x => x.pass).length}/${l.length}`); } catch (e) { console.log('legacy source proofs unavailable: ' + e.message); }
console.log(`verdict: ${r.verdict}; paidRelease=${r.paidRelease} (a passing check is not release approval)`);
if (errs.length) { console.error(errs.join('\n')); process.exit(1); }
console.log('check ok');
