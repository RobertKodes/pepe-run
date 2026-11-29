// Restart of the shipped operator assembly (services/main/application.mjs) on a restored data directory.
// Order: prove the directory matches its verified backup, prove the RPC providers are current for the
// restored index cursor, claim a writer generation above the fenced source, start the composition, and
// prove paid admission is still closed. A writer guard closes the composition the moment its generation
// is fenced. Nothing here can open paid admission: that still needs the external approval report.
import { verifyRestored, claimWriter, assertWriter } from '../../../backend/store/recovery/index.mjs';
import { RecoveryError } from '../../../backend/store/recovery/fence.mjs';
import { createApplication } from '../application.mjs';

const fail = code => { throw new RecoveryError(code); };

/**
 * Accepts a provider set for a restored index cursor only when every provider's finalized head agrees on
 * number and hash, is at or beyond the cursor, is fresh, and still has the cursor block on its canonical chain.
 * providers: [{ name, finalized: async () => ({number, hash, timestamp}), blockHash: async n => hash }]
 */
export async function checkProviders({ cursor, providers, nowSeconds, staleAfterSeconds = 120 }) {
  if (!Array.isArray(providers) || providers.length < 2) fail('TWO_PROVIDERS_REQUIRED');
  if (!Number.isSafeInteger(nowSeconds) || !Number.isSafeInteger(staleAfterSeconds)) fail('INVALID_ARGUMENT');
  const heads = [];
  for (const p of providers) {
    let head;
    try { head = await p.finalized(); } catch { fail('PROVIDER_UNAVAILABLE'); }
    if (!Number.isSafeInteger(head?.number) || typeof head.hash !== 'string') fail('PROVIDER_UNAVAILABLE');
    if (nowSeconds - head.timestamp > staleAfterSeconds) fail('STALE_PROVIDER');
    if (cursor && head.number < cursor.number) fail('STALE_PROVIDER');
    heads.push({ name: p.name, ...head });
  }
  if (heads.some(h => h.number !== heads[0].number || h.hash !== heads[0].hash)) fail('PROVIDER_DISAGREEMENT');
  if (cursor?.hash) {
    for (const p of providers) if (await p.blockHash(cursor.number) !== cursor.hash) fail('CURSOR_NOT_CANONICAL');
  }
  return { status: 'agreed', head: { number: heads[0].number, hash: heads[0].hash }, providers: heads.map(h => h.name) };
}

const health = async api => {
  const out = await api.handle({ method: 'GET', path: '/v1/health', headers: {}, body: '', clientId: 'restore-check' });
  return { status: out.status, ...JSON.parse(out.body || '{}') };
};

/**
 * Starts the assembly on `dataDir` after a restore. Returns { app, token, health, close }.
 * Refuses (and closes) when the restored composition reports paid readiness: reopening paid admission
 * after a restore is an approval decision taken outside this module, never a side effect of a restart.
 */
export async function startRecoveredService({
  dataDir, backupPath, holder, config = {}, publicRoot, providers, cursor, nowSeconds,
  createApplicationImpl = createApplication, options = {}, guardIntervalMs = 1000, onFault = () => {}, schedule = true,
}) {
  const record = verifyRestored(dataDir, backupPath);
  const chain = await checkProviders({ cursor, providers, nowSeconds, staleAfterSeconds: config.indexer?.staleAfterSeconds ?? 120 });
  const token = claimWriter(dataDir, holder);
  const app = await createApplicationImpl({ ...config, dataDir }, { publicRoot, ...options, writerToken: token });
  let timer, closed;
  const close = () => closed ??= (async () => { clearInterval(timer); await app.close(); })();
  try {
    const status = await health(app.api);
    if (status.paidReady !== false) fail('PAID_ADMISSION_OPEN_AFTER_RESTORE');
    assertWriter(token);
    app.start({ schedule });
    timer = setInterval(() => {
      try { assertWriter(token); } catch (error) { onFault('recovery', error.code ?? 'FENCED'); close().catch(() => {}); }
    }, guardIntervalMs);
    timer.unref?.();
    return { app, token, record, chain, health: status, close, get closed() { return !!closed; } };
  } catch (error) { await close(); throw error; }
}
