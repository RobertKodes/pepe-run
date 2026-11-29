// Renders REPORT.md from report.json. Pure function: the checker re-renders and compares.
export function renderMarkdown(r) {
  const L = [];
  const row = (...c) => L.push('| ' + c.join(' | ') + ' |');
  L.push('# PEPE RUN E5 contract review (RunArcade + RunVerifier)', '');
  L.push(`Generated from [report.json](report.json) by \`test/review-e5-contracts/gen.mjs\`. Starting commit \`${r.startingCommit}\`.`, '');
  L.push('## Gates', '');
  L.push(`- **gates.contracts: ${r.gates.contracts}** — ${r.gates.contractsReasons.join('; ') || 'no open material finding or missing lane'}`);
  L.push(`- **gates.launch: ${r.gates.launch}** — ${r.gates.launchReasons.join('; ')}`);
  L.push(`- Paid admission: **${r.paidAdmission}**.`, '');
  L.push('> ' + r.authorship, '');
  L.push('## Binding', '');
  L.push(`Compiler ${r.compiler.solc} (${r.compiler.frontend}), ${r.compiler.forge}; optimizer ${r.compiler.foundryToml.optimizer} runs ${r.compiler.foundryToml.optimizer_runs}, evm ${r.compiler.foundryToml.evm_version}, bytecode_hash ${r.compiler.foundryToml.bytecode_hash}, cbor_metadata ${r.compiler.foundryToml.cbor_metadata}.`, '');
  row('Contract', 'fresh creation keccak', 'fresh runtime keccak', 'runtime bytes', '= committed', '= manifest');
  row('---', '---', '---', '---', '---', '---');
  for (const [n, a] of Object.entries(r.freshArtifacts)) row(n, `\`${a.creationBytecodeKeccak256}\``, `\`${a.runtimeBytecodeKeccak256}\``, a.runtimeBytes, a.matchesCommittedArtifact, a.matchesManifest);
  L.push('', 'Source and evidence SHA-256 hashes are listed in report.json (`hashes`, `evidenceHashes`).', '');
  L.push('## Lanes', '');
  row('Lane', 'required', 'status');
  row('---', '---', '---');
  for (const l of r.lanes) row(l.id, l.required, l.status + (l.note ? ` — ${l.note}` : ''));
  L.push('', `Review suite: ${r.counts.pass} pass, ${r.counts.fail} fail, ${r.counts.skip} skip of ${r.counts.total} (fixture).`, '');
  L.push('## Properties', '');
  for (const p of r.properties) L.push(`- **${p.id}** (${p.status}): ${p.claim} Tests: ${p.tests.map((t) => '`' + t + '`').join(', ')}.`);
  L.push('', '## Signer-independent ranking path', '');
  L.push(`**Exists: ${r.rankingPath.exists}.** ${r.rankingPath.determination}`, '');
  L.push('## Findings', '');
  for (const f of r.findings) {
    L.push(`### ${f.id} — ${f.title}`, '');
    L.push(`- Severity: **${f.severity}**; status: **${f.status}**`);
    L.push(`- Location: ${f.location.map((l) => `\`${l.file}:${l.line}\``).join(', ')}`);
    L.push(`- Reproduction: ${f.reproduction.map((t) => '`' + t + '`').join(', ')}`);
    L.push(`- ${f.description}`);
    L.push(`- Closure evidence: ${f.closureEvidence}`, '');
  }
  L.push('## Evidence reviewed', '');
  for (const [k, v] of Object.entries(r.evidenceReview)) L.push(`- **${k}**${v.class ? ` (${v.class})` : ''}: ${v.reading ?? v.note ?? JSON.stringify(v)}`);
  L.push('', '## Evidence classes', '');
  for (const [k, v] of Object.entries(r.evidenceClasses)) L.push(`- ${k}: ${v}`);
  L.push('', '## Reproduce', '');
  L.push('```sh', 'node docs/review/e5-contracts/check.mjs            # offline: hashes, evidence, consistency', 'node test/review-e5-contracts/gen.mjs [--shim] [--live] # needs forge; regenerates the report', '```', '');
  L.push(`Preserved: ${r.preserved}`, '');
  return L.join('\n');
}
