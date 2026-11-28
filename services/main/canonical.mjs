import { RECOVERY_SINKS } from '../../backend/store/canonical.mjs';

export { RECOVERY_SINKS };

/**
 * Live canonical retention guard for SessionStore (docs/canonical-recovery/README.md, "Exact private APIs
 * for assembly"): a synchronous view of the running coordinator. It is false before start, after close,
 * while the indexer is missing, and whenever the indexer reports any pending recovery, delivery or fault.
 */
export function createCanonicalGuard({ indexer, accepting }) {
  if (typeof indexer !== 'function' || typeof accepting !== 'function') throw new TypeError('Canonical guard needs live views');
  return () => {
    try { return accepting() === true && indexer()?.canonicalStatus().ready === true; } catch { return false; }
  };
}

/** Attach every recovery sink the indexer waits for. A missing revoke/complete pair is an assembly fault. */
export function attachRecovery(indexer, sinks) {
  for (const name of RECOVERY_SINKS) {
    const sink = sinks?.[name];
    if (typeof sink?.reconcileCanonicalRecovery !== 'function' || typeof sink?.completeCanonicalRecovery !== 'function') {
      throw new Error('Recovery sink missing: ' + name);
    }
  }
  indexer.attachRecoverySinks(Object.fromEntries(RECOVERY_SINKS.map(name => [name, sinks[name]])));
  return sinks;
}
