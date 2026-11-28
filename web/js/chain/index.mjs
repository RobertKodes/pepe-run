// Public entry point of the PEPE RUN browser wallet / contract / API client. See README.md.
export { ChainError, checksumAddress, admissionDigest, personalMessageDigest } from './abi.mjs';
export { PINNED } from './pinned.mjs';
export { SUPPORTED_WALLETS, createProviderRegistry, createWalletSession, validateAnnouncement, walletErrorCode } from './provider.mjs';
export {
  SINK, DEV, MAINNET_IMD, ACTION, PRICE_UNITS, SPLIT_BPS, SINK_DISCLOSURE,
  parseDeploymentConfig, createReader, verifyDeployment, contractReads, maskImmutables, readPurchaseState, assertPurchaseReady, EVENT,
} from './contract.mjs';
export { createApiClient, validateChallenge, validateQuote, expectedSiweMessage } from './api.mjs';
export { createPurchaseFlow, waitForReceipt, parsePurchaseLogs, purchaseCalldata, approveCalldata } from './purchase.mjs';
export { createPaidRunClient, WS_PROTOCOL, RUN_ACTIONS } from './runtime.mjs';

import { fail } from './abi.mjs';
import { createReader, verifyDeployment } from './contract.mjs';

/**
 * Fetch the operator-published deployment descriptor (same schema as deployments/chain-1.json) from a
 * same-origin URL. A descriptor with any null address is refused with DEPLOYMENT_MISSING; nothing is defaulted.
 */
export async function loadDeploymentConfig(url, { fetch = globalThis.fetch } = {}) {
  let res; try { res = await fetch(url, { credentials: 'omit', cache: 'no-store', redirect: 'error' }); } catch { fail('DEPLOYMENT_MISSING', 'unreachable'); }
  if (!res.ok) fail('DEPLOYMENT_MISSING', `HTTP ${res.status}`);
  try { return await res.json(); } catch { fail('DEPLOYMENT_INVALID', 'json'); }
}

/**
 * Readiness of the paid path for the connected wallet: chain 1, verified deployment identity, storage-backed
 * purchase state (roles configured and matching the published descriptor, purchases not paused), server gates open.
 * Returns {paid:false, reasons, deployment} instead of throwing so the UI keeps free play available.
 * `deployment` is returned whenever identity verified, even when purchases are closed, so read-only paths
 * (skin restore from wallet ownership, Royal status, payouts) never depend on purchase approval.
 */
export async function paidReadiness({ walletSession, api, deploymentConfig }) {
  const reasons = [];
  let deployment = null;
  try { walletSession.assertCurrent(); } catch (e) { reasons.push({ code: e.code ?? 'WALLET_NOT_CONNECTED', component: 'wallet' }); }
  if (!reasons.length) {
    try { deployment = await verifyDeployment(createReader(walletSession.request), deploymentConfig); }
    catch (e) { reasons.push({ code: e.code ?? 'DEPLOYMENT_INVALID', component: 'contract' }); }
  }
  if (deployment && deployment.purchase?.ready !== true) for (const r of deployment.purchase?.reasons ?? [{ code: 'PURCHASE_STATE_UNKNOWN' }]) reasons.push(r);
  if (!api || typeof api.assertPaidOpen !== 'function') reasons.push({ code: 'API_NOT_CONFIGURED', component: 'api' });
  else { try { await api.assertPaidOpen(); } catch (e) { for (const r of e.reasons ?? [{ code: e.code, component: 'api' }]) reasons.push(r); } }
  return Object.freeze({ paid: reasons.length === 0, reasons: Object.freeze(reasons), deployment });
}
