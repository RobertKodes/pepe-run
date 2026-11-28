// Operator CLI for the service restore procedure (docs/operations/service-restore/README.md).
//   node services/main/recovery/cli.mjs backup  --data=/var/lib/peperun/main --out=/backups/peperun
//   node services/main/recovery/cli.mjs verify  --backup=/backups/peperun/<id>
//   node services/main/recovery/cli.mjs fence   --data=/var/lib/peperun/main --by=<operator-id> --reason="<incident>"
//   node services/main/recovery/cli.mjs restore --backup=/backups/peperun/<id> --target=/var/lib/peperun/main-r1 [--source=<fenced dir> | --fenced-generation=N]
//   node services/main/recovery/cli.mjs prune   --out=/backups/peperun --keep-last=N --keep-days=D
// Prints one JSON line. Never prints file contents, secrets or configuration.
import { parseArgs } from 'node:util';
import { createBackup, fenceWriter, pruneBackups, restoreBackup, verifyBackup, DATABASE_FILES } from '../../../backend/store/recovery/index.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, out: { type: 'string' }, backup: { type: 'string' }, target: { type: 'string' },
  source: { type: 'string' }, 'fenced-generation': { type: 'string' }, by: { type: 'string' }, reason: { type: 'string' },
  databases: { type: 'string' }, 'keep-last': { type: 'string' }, 'keep-days': { type: 'string' },
} });
const started = Date.now();
try {
  const command = positionals[0];
  let result;
  if (command === 'backup') {
    const databases = values.databases ? values.databases.split(',') : DATABASE_FILES;
    const { path, manifest } = await createBackup({ dataDir: values.data, backupRoot: values.out, databases });
    result = { path, id: manifest.id, mode: manifest.mode, earliestCapture: manifest.earliestCapture,
      files: Object.fromEntries(Object.entries(manifest.files).map(([n, f]) => [n, { sha256: f.sha256, userVersion: f.userVersion, rows: f.rows }])) };
  } else if (command === 'verify') {
    const m = verifyBackup(values.backup);
    result = { id: m.id, verified: true, files: Object.keys(m.files) };
  } else if (command === 'fence') {
    const r = fenceWriter(values.data, { by: values.by, reason: values.reason });
    result = { fencedGeneration: r.generation, state: r.state };
  } else if (command === 'restore') {
    const fencedGeneration = values['fenced-generation'] === undefined ? undefined : Number(values['fenced-generation']);
    const { path, record } = restoreBackup({ backupPath: values.backup, targetDir: values.target, sourceDir: values.source, fencedGeneration });
    result = { path, backup: record.backup, fencedGeneration: record.fencedGeneration, restoreMs: record.restoredAt - record.startedAt };
  } else if (command === 'prune') {
    result = pruneBackups(values.out, { keepLast: Number(values['keep-last']), keepDays: Number(values['keep-days']) });
  } else throw Object.assign(new Error('usage'), { code: 'USAGE' });
  console.log(JSON.stringify({ ok: true, command, ms: Date.now() - started, ...result }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: /^[A-Z_]{1,64}$/.test(error.code ?? '') ? error.code : 'FAILED' }));
  process.exitCode = 1;
}
