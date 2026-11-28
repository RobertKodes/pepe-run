import { spawnSync } from 'node:child_process';
import { basename, extname } from 'node:path';
import { cli, filesIn, ROOT, run } from './common.mjs';

// Components can add checks without changing package.json. Each check runs at the root.
const checkName = /^check(?:[-_].+)?\.(?:mjs|js|cjs|py|sh)$/;
function commandFor(file) {
  // Preserve the original script and its relative asset reads under type: module.
  if (file === 'media/sfx/check.js') return [process.execPath, ['tools/run-commonjs.mjs', file]];
  if (extname(file) === '.py') return ['python3', [file]];
  if (extname(file) === '.sh') return ['sh', [file]];
  return [process.execPath, [file]];
}

cli(async () => {
  if (process.env.PEPERUN_AGGREGATE_CHECK_ACTIVE === '1') throw new Error('Recursive aggregate check invocation');
  process.env.PEPERUN_AGGREGATE_CHECK_ACTIVE = '1';
  let failures = 0;
  async function step(name, command, args) {
    console.log(`\nRunning ${name}`);
    const result = await run(command, args);
    if (result.code !== 0) failures++;
    console.log(`${result.code === 0 ? 'PASS' : 'FAIL'} ${name} (${result.detail})`);
  }

  await step('tests', process.execPath, ['tools/test.mjs']);
  try {
    const checks = (await filesIn('.', { exclude: (path) => ['dist', 'out', 'cache'].includes(path) })).filter((file) =>
      file !== 'tools/check.mjs' && checkName.test(basename(file)));
    for (const file of checks) await step(file, ...commandFor(file));
  } catch (error) {
    failures++;
    console.error(`FAIL check discovery (${error.message})`);
  }

  const forge = spawnSync('forge', ['--version'], { cwd: ROOT, stdio: 'ignore' });
  if (forge.error?.code === 'ENOENT') {
    console.log('SKIP forge test --offline (forge is not installed)');
  } else if (forge.error || forge.status !== 0) {
    failures++;
    console.error(`FAIL forge availability (${forge.error?.message ?? `exit ${forge.status}, signal ${forge.signal}`})`);
  } else {
    await step('forge test --offline', 'forge', ['test', '--offline']);
  }
  console.log(`\nCheck complete: ${failures} failed step${failures === 1 ? '' : 's'}.`);
  process.exitCode = failures ? 1 : 0;
});
