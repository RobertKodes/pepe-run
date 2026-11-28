import { createPeerHandler, RawJson } from '../verifier/transport.mjs';
import { createEvidencePager } from '../verifier/evidence-pages.mjs';
import { createWitnessPager } from '../verifier/service.mjs';
import { check, witnessBody } from './schema.mjs';
import { fail, safeAdapterError } from './errors.mjs';

// Reuses the verifier's authenticated request AND response protocol. Peer roles are provisioned
// server-side. Browser cookies and runtime player tokens never authenticate these endpoints.
export function createInternalHandler({ runtime, witness, peerConfig, clock, pager = {} }) {
  if (!peerConfig) return null;
  const peers = peerConfig.peers ?? {}, ids = role => Object.keys(peers).filter(id => peers[id].roles?.includes(role));
  if (Object.keys(peers).length > 32) fail('INVALID_ARGUMENT');
  const keys = new Set();
  for (const p of Object.values(peers)) {
    if (!Array.isArray(p.roles) || !p.roles.length || new Set(p.roles).size !== p.roles.length ||
      p.roles.some(r => !['verifier', 'runtime', 'witness-reader'].includes(r)) ||
      p.roles.includes('runtime') && p.roles.length !== 1 || p.roles.includes('verifier') && p.runtimeCredential === undefined ||
      typeof p.secret !== 'string' || keys.has(p.secret.toLowerCase())) fail('INVALID_ARGUMENT');
    keys.add(p.secret.toLowerCase());
  }
  const safe = fn => async args => {
    try {
      const out = await fn(args);
      if (Buffer.byteLength(out instanceof RawJson ? out.text : JSON.stringify(out)) > 4 * 1024 * 1024) fail('UNAVAILABLE');
      return out;
    } catch (e) { throw safeAdapterError(e); }
  };
  const credential = peer => { const c = peers[peer]?.runtimeCredential; if (c === undefined) fail('UNAUTHENTICATED'); return c; };
  // Terminal evidence leaves only as an immutable manifest plus hash-committed pages, each response < 1 MiB.
  // The pager is keyed by (session, verifier peer) because the export names the verifier it was revealed to.
  const runtimePager = runtime ? createEvidencePager({ kind: 'runtime', ...(clock ? { clock } : {}), ...pager,
    version: runtime.evidenceVersion,
    load: (id, ctx) => runtime.revealForVerifier(id, credential(ctx.peer)) }) : null;
  const witnessPager = witness ? createWitnessPager(witness, { ...(clock ? { clock } : {}), ...pager }) : null;
  const SID = '(0x[0-9a-f]{64})', ROOT = '(0x[0-9a-f]{64})', IDX = '(0|[1-9][0-9]{0,3})';
  const routes = [
    { method: 'GET', path: new RegExp(`^/v1/verifier/sessions/${SID}/evidence/manifest$`), peers: ids('verifier'), run: safe(({ peer, params }) => {
      if (!runtimePager) fail('UNAVAILABLE'); return runtimePager.manifest(params[0], { peer });
    }) },
    { method: 'GET', path: new RegExp(`^/v1/verifier/sessions/${SID}/evidence/${ROOT}/${IDX}$`), peers: ids('verifier'), run: safe(({ peer, params }) => {
      if (!runtimePager) fail('UNAVAILABLE'); return runtimePager.page(params[0], params[1], Number(params[2]), { peer });
    }) },
    { method: 'GET', path: new RegExp(`^/v1/witness/sessions/${SID}/manifest$`), peers: ids('witness-reader'), run: safe(({ peer, params }) => {
      if (!witnessPager) fail('UNAVAILABLE'); return witnessPager.manifest(params[0], { peer });
    }) },
    { method: 'GET', path: new RegExp(`^/v1/witness/sessions/${SID}/pages/${ROOT}/${IDX}$`), peers: ids('witness-reader'), run: safe(({ peer, params }) => {
      if (!witnessPager) fail('UNAVAILABLE'); return witnessPager.page(params[0], params[1], Number(params[2]), { peer });
    }) },
    { method: 'GET', path: new RegExp(`^/v1/verifier/sessions/${SID}/canonical$`), peers: ids('verifier'), run: safe(({ peer, params }) => {
      credential(peer);
      if (!runtime?.assertAttestable) fail('UNAVAILABLE');
      return runtime.assertAttestable(params[0]);
    }) },
    // Legacy single-response export: still authenticated and bounded to 4 MiB (UNAVAILABLE above); verifiers use the pages.
    { method: 'GET', path: /^\/v1\/verifier\/sessions\/(0x[0-9a-f]{64})\/evidence$/, peers: ids('verifier'), run: safe(({ peer, params }) => {
      if (!runtime) fail('UNAVAILABLE'); return runtime.revealForVerifier(params[0], credential(peer));
    }) },
    { method: 'POST', path: /^\/v1\/verifier\/terminal$/, peers: ids('verifier'), run: safe(({ peer, body }) => {
      check('terminal', body); if (!runtime) fail('UNAVAILABLE'); return runtime.terminalIndex(credential(peer), body);
    }) },
    { method: 'GET', path: /^\/v1\/witness\/health$/, peers: ids('runtime'), run: safe(async () => {
      if (!witness) fail('UNAVAILABLE'); return { ok: await witness.health() === true };
    }) },
    ...['open', 'append', 'seal'].map(op => ({ method: 'POST', path: new RegExp('^/v1/witness/' + op + '$'), peers: ids('runtime'), run: safe(({ body }) => {
      witnessBody(op, body); if (!witness) fail('UNAVAILABLE'); return witness[op](body);
    }) })),
    { method: 'GET', path: /^\/v1\/witness\/sessions\/(0x[0-9a-f]{64})$/, peers: ids('witness-reader'), run: safe(async ({ params }) => {
      if (!witness) fail('UNAVAILABLE'); const record = await witness.record(params[0]);
      if (!record) fail('NOT_FOUND'); if (!record.terminalRoot) fail('WITNESS_UNSEALED'); return record;
    }) },
  ];
  return createPeerHandler({ selfId: peerConfig.selfId, peers: Object.fromEntries(Object.entries(peers).map(([id, p]) => [id, p.secret])), routes, clock });
}
