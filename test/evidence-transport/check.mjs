// Terminal-evidence transport acceptance check. Executes the transport regressions over real loopback HTTP
// and the affected existing API, runtime and verifier checks. Offline; no configuration or credentials.
import { spawnSync } from 'node:child_process';
const steps = [
  ['syntax', ['--check', 'services/verifier/evidence-pages.mjs']],
  ['syntax', ['--check', 'services/verifier/transport.mjs']],
  ['syntax', ['--check', 'services/verifier/service.mjs']],
  ['syntax', ['--check', 'services/api/peers.mjs']],
  ['evidence-transport regressions', ['test/evidence-transport/transport.test.mjs']],
  ['verifier check', ['services/verifier/check.mjs']],
  ['api check', ['services/api/check.mjs']],
  ['runtime check', ['backend/runtime/check.mjs']],
];
const outcomes = [];
for (const [name, args] of steps) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', timeout: 900000 });
  const status = r.status ?? 1;
  outcomes.push({ name, command: 'node ' + args.join(' '), status, ms: Date.now() - t0 });
  if (r.error) console.error(`${name} could not run: ${r.error.code}`);
}
for (const o of outcomes) console.log(`${o.status === 0 ? 'PASS' : 'FAIL'} ${o.command} (${o.ms} ms)`);
const failed = outcomes.filter(o => o.status !== 0).length;
console.log(failed ? `evidence-transport check FAILED (${failed} step(s))` : 'evidence-transport check passed (not a release approval)');
process.exitCode = failed ? 1 : 0;
