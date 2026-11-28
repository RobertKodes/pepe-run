import assert from 'node:assert/strict';
import { createProofs } from '../../services/main/proofs.mjs';

export async function checkProofs() {
  const proofs = createProofs();
  const recovery = { generation: 1, payload: 'x'.repeat(300 * 1024) };
  function verify(kind, record) {
    assert.equal(proofs.authorize(kind, { recovery: { ...record, generation: 2 } }), false);
    assert.equal(proofs.authorize('purchase', { recovery: { generation: 1 } }), false);
    assert.equal(proofs.authorize(kind, { recovery: structuredClone(record) }), true);
    assert.equal(proofs.authorize(kind, { recovery: record }), false);
  }
  const sink = proofs.indexerSink({
    reconcileCanonicalRecovery: record => verify('canonical-recovery', record),
    completeCanonicalRecovery: record => verify('canonical-recovery-complete', record),
  });
  assert.equal(proofs.authorize('canonical-recovery', { recovery }), false);
  await sink.reconcileCanonicalRecovery(recovery);
  await sink.completeCanonicalRecovery(recovery);
  assert.equal(proofs.authorize('canonical-recovery-complete', { recovery }), false);
  await assert.rejects(sink.reconcileCanonicalRecovery({ payload: 'x'.repeat(16 << 20) }), { code: 'PAYLOAD_TOO_LARGE' });
  await assert.rejects(proofs.run(() => proofs.record('purchase', { recovery })), { code: 'PAYLOAD_TOO_LARGE' });
  console.log('PASS exact single-use recovery proofs and 16 MiB encoding fence');
}
