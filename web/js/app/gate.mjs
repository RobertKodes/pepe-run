// Paid-path gate shared by every paid control. Enabled only when the wallet is on chain 1 AND
// paidReadiness() (verified deployment + server security/infrastructure/legal gates) says paid:true.
// The UI disables controls from this; the services (api.assertPaidOpen, purchase flow) enforce it again.
export const REASON_TEXT = Object.freeze({
  API_NOT_CONFIGURED: 'Game API not connected (no API origin published for this site).',
  WALLET_NOT_CONNECTED: 'Wallet not connected.',
  WRONG_CHAIN: 'Wallet is not on Ethereum mainnet (chain 1).',
  DEPLOYMENT_MISSING: 'Contracts not deployed / deployment not published.',
  DEPLOYMENT_INVALID: 'Published deployment failed verification.',
  PAID_DISABLED: 'Paid play disabled by the server gates.',
  UNAVAILABLE: 'Game API unreachable.',
  SWAP_POLICY_MISSING: 'Swap not enabled: no published swap policy.',
  SWAP_DISABLED: 'Swap disabled by operator policy.',
  APPROVAL_MISSING: 'Swap legal/eligibility approval not published.',
  ELIGIBILITY_CHECK_MISSING: 'Swap eligibility check not connected.',
  NOT_ELIGIBLE: 'This wallet is not eligible.',
  ELIGIBILITY_UNAVAILABLE: 'Swap eligibility check unavailable right now.',
  SWAP_POLICY_INVALID: 'Published swap policy failed validation.',
  SWAP_POLICY_UNREACHABLE: 'Swap policy could not be loaded.',
  SWAP_ROUTE_MISMATCH: 'Swap policy route does not match the pinned mainnet route.',
  SWAP_UNAVAILABLE: 'Swap unavailable.',
  STALE_QUOTE: 'Quote is stale (expired, superseded or too many blocks old): request a new quote.',
  USER_REJECTED: 'Cancelled in the wallet or confirmation dialog.',
  SIMULATION_FAILED: 'Simulation failed: nothing was sent.',
  INSUFFICIENT_ETH: 'Not enough ETH for the maximum input plus gas.',
  MAX_ETH_EXCEEDED: 'Live quote with slippage exceeds your ETH cap.',
  MAX_ETH_REQUIRED: 'Enter the maximum ETH you are willing to spend.',
  BAD_AMOUNT: 'Enter a valid IMD amount.',
  BAD_SLIPPAGE: 'Slippage outside the allowed range.',
  BAD_DEADLINE: 'Deadline outside the allowed range.',
  ACCOUNT_CHANGED: 'Wallet account or network changed: cancelled.',
  SWAP_REVERTED: 'Swap transaction reverted.',
  OUTPUT_MISMATCH: 'Receipt does not show the exact IMD output to your address.',
  SWAP_NOT_MINED: 'Swap not mined before the timeout.',
  CONFIRM_REQUIRED: 'Explicit confirmation required.',
  WRONG_CHAIN_ROUTE: 'Route verification failed.',
  ROUTE_CODE_MISMATCH: 'A pinned contract has unexpected code: refused.',
  ROUTE_CODE_MISSING: 'A pinned contract has no code on this chain: refused.',
  POOL_NO_LIQUIDITY: 'Pool has no liquidity.',
});
export const reasonText = (r) => { const c = typeof r === 'string' ? r : r?.code; return REASON_TEXT[c] || ('Not available: ' + String(c || 'unknown').replace(/[^A-Z0-9_]/gi, '')); };

export function paidGate({ apiConfigured, walletStatus, readiness }) {
  const reasons = [];
  if (!apiConfigured) reasons.push('API_NOT_CONFIGURED');
  if (walletStatus !== 'connected') reasons.push(walletStatus === 'wrong-chain' ? 'WRONG_CHAIN' : 'WALLET_NOT_CONNECTED');
  if (!readiness) { if (apiConfigured && walletStatus === 'connected') reasons.push('PAID_DISABLED'); }
  else if (readiness.paid !== true) for (const r of readiness.reasons || []) reasons.push(r.code || String(r));
  const uniq = [...new Set(reasons)];
  return Object.freeze({ enabled: uniq.length === 0 && readiness?.paid === true, reasons: Object.freeze(uniq) });
}
