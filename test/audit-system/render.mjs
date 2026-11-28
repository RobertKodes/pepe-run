// Renders docs/audit/system/report.md from report.json. With --pin, re-hashes every pinned source first.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const root = new URL('../../', import.meta.url);
export const sha = p => createHash('sha256').update(readFileSync(new URL(p, root))).digest('hex');
const path = new URL('docs/audit/system/report.json', root);
const r = JSON.parse(readFileSync(path, 'utf8'));
if (process.argv.includes('--pin')) {
  for (const p of Object.keys(r.pinnedSources)) r.pinnedSources[p] = sha(p);
  writeFileSync(path, JSON.stringify(r, null, 1) + '\n');
}
const row = a => '| ' + a.map(x => String(x ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ') + ' |';
const md = [
  `# PEPE RUN integrated system re-audit (system-retest)`, '',
  `**Verdict: ${r.verdict}. paidRelease=${r.paidRelease}.** ${r.verdictNote}`, '',
  `Audited commit: \`${r.baseCommit}\`. Prior review preserved: [report-prior-5acf65c.md](report-prior-5acf65c.md) (base ${r.priorReview.baseCommit}).`, '',
  `## Reviewer and authorship conflict`, r.reviewer.authorship, '',
  `## How to reproduce`, ...r.reproduce.map(c => '- `' + c + '`'), '',
  `## Executable attacks (${r.attacks.length})`, row(['id', 'attack', 'test', 'outcome', 'status']), row(['---', '---', '---', '---', '---']),
  ...r.attacks.map(a => row([a.id, a.attack, a.test + ' :: ' + a.name, a.outcome, a.status])), '',
  `## Findings`, row(['id', 'severity', 'status', 'title', 'evidence', 'residual trust']), row(['---', '---', '---', '---', '---', '---']),
  ...r.findings.map(f => row([f.id, f.severity, f.status, f.title, f.evidence, f.residualTrust])), '',
  ...r.findings.map(f => `- **${f.id}** ${f.detail} Affected: ${f.affected.map(p => '`' + p + '` ' + (r.pinnedSources[p] ?? '').slice(0, 16)).join(', ')}. Next: ${f.next}`), '',
  `## score-security-path challenged independently`, r.scoreSecurityChallenge, '',
  `## Reproduced lanes`, row(['command', 'exit', 'covers', 'does not cover']), row(['---', '---', '---', '---']),
  ...r.lanes.map(l => row([l.command, l.exit, l.covers, l.notCovered])), '',
  `## Capacity limits`, ...r.capacityLimits.map(x => '- ' + x), '',
  `## Eligibility gate matrix`, row(['gate', 'state', 'evidence']), row(['---', '---', '---']), ...r.gateMatrix.map(g => row([g.gate, g.state, g.evidence])), '',
  `## Missing inputs`, ...r.missingInputs.map(x => '- ' + x), '',
  `## Explicitly untested`, ...r.untested.map(x => '- ' + x), '',
  `## Pinned sources (sha256)`, ...Object.entries(r.pinnedSources).map(([p, h]) => `- \`${p}\` ${h}`), '',
  `A passing \`node docs/audit/system/check.mjs\` means this review is delivered and its attacks still reproduce. It is not release approval.`, '',
].join('\n');
writeFileSync(new URL('docs/audit/system/report.md', root), md);
console.log('rendered report.md');
