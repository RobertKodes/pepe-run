// Paid purchase lifecycle: gate -> quote validation -> on-chain admission simulation -> exact approval ->
// purchase simulation -> explicit confirmation -> receipt (status / replacement / revert) -> finalized entry.
// Success is only ever derived from chain receipts, finalized blocks and the finalized indexer projection.
import { ChainError, fail, encodeCall, decodeWords, isHex, quantity, sameAddress, toQuantity } from './abi.mjs';
import { SIG, ACTION, EVENT, contractReads, assertPurchaseReady } from './contract.mjs';
import { validateQuote } from './api.mjs';
import { walletErrorCode } from './provider.mjs';

const admissionValues = a => a; // tuple fields are read by name in encodeArgs
const ADMISSION_TUPLE_TYPES = [['address', 'wallet'], ['uint8', 'action'], ['uint256', 'sku'], ['uint256', 'epoch'], ['uint256', 'nonce'],
  ['uint256', 'expiry'], ['bytes32', 'rulesHash'], ['bytes32', 'termsHash'], ['bytes32', 'policyHash'], ['bytes32', 'seedCommitment']];

export const purchaseCalldata = (quote) => encodeCall(SIG.purchase, [ADMISSION_TUPLE_TYPES, 'bytes'], [admissionValues(quote.admission), quote.signature]);
export const verifyAdmissionCalldata = (quote, authority) =>
  encodeCall(SIG.verifyAdmission, [ADMISSION_TUPLE_TYPES, 'address', 'bytes'], [quote.admission, authority, quote.signature]);
export const approveCalldata = (spender, amount) => encodeCall(SIG.approve, ['address', 'uint256'], [spender, amount]);

/**
 * Wait for a transaction outcome. Returns {status:'success'|'reverted', receipt} or {status:'replaced'|'dropped'}.
 * A transaction is treated as replaced when it disappears and the sender's mined nonce has passed it.
 */
export async function waitForReceipt(request, { hash, from, sleep, pollMs, deadlineMs, now }) {
  let nonce = null;
  const receipt = async () => {
    const r = await request('eth_getTransactionReceipt', [hash]);
    if (r && (r.transactionHash?.toLowerCase() !== hash.toLowerCase() || !isHex(r.blockHash, 32))) fail('RPC_BAD_RESPONSE', 'receipt');
    return r && { status: r.status === '0x1' ? 'success' : 'reverted', receipt: r };
  };
  for (;;) {
    const got = await receipt(); if (got) return got;
    const tx = await request('eth_getTransactionByHash', [hash]);
    if (tx) { if (!sameAddress(tx.from, from)) fail('RPC_BAD_RESPONSE', 'tx sender'); nonce = quantity(tx.nonce); }
    if (nonce !== null && quantity(await request('eth_getTransactionCount', [from, 'latest'])) > nonce) {
      return (await receipt()) ?? { status: 'replaced', nonce };
    }
    if (now() > deadlineMs) return { status: 'dropped' };
    await sleep(pollMs);
  }
}

/** Find this purchase's AdmissionConsumed log (from the arcade, for this wallet and nonce). */
export function parsePurchaseLogs(receipt, { arcade, wallet, nonce }) {
  const pad = a => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
  for (const l of receipt.logs ?? []) {
    if (!sameAddress(l.address, arcade) || l.topics?.[0] !== EVENT.AdmissionConsumed) continue;
    if (l.topics[2]?.toLowerCase() !== pad(wallet)) continue;
    const [action, sku, n] = decodeWords(['uint8', 'uint256', 'uint256'], l.data);
    if (n !== BigInt(nonce)) continue;
    return { entryId: BigInt(l.topics[1]), epoch: BigInt(l.topics[3]), action: Number(action), sku: Number(sku) };
  }
  return null;
}

/**
 * @param o.wallet   provider.mjs wallet session (connected to chain 1)
 * @param o.reader   contract.mjs reader over the same wallet provider
 * @param o.deployment verified deployment from verifyDeployment()
 * @param o.api      api.mjs client, already signed in for this action/sku
 * @param o.confirm  async ({kind,...}) => true only after the user explicitly confirmed in app UI
 * @param o.onStep   optional progress callback ({step,...})
 */
export function createPurchaseFlow({ wallet, reader, deployment, api, confirm, onStep, sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = () => Date.now(), pollMs = 4000, receiptTimeoutMs = 30 * 60_000, finalityTimeoutMs = 60 * 60_000 }) {
  if (!wallet || !reader || !deployment || !api || typeof confirm !== 'function') fail('PURCHASE_NOT_CONFIGURED');
  const reads = contractReads(reader, deployment);
  const step = (s, x = {}) => onStep?.({ step: s, ...x });
  const ask = async (req) => { if (await confirm(req) !== true) fail('CANCELLED'); };
  const send = async (from, to, data) => {
    try {
      const h = await wallet.request('eth_sendTransaction', [{ from, to, data, value: '0x0' }]);
      if (!isHex(h, 32)) fail('RPC_BAD_RESPONSE', 'tx hash'); return h;
    } catch (e) { fail(walletErrorCode(e)); }
  };

  async function waitFinalized(receipt) {
    const until = now() + finalityTimeoutMs, bn = quantity(receipt.blockNumber);
    for (;;) {
      const fin = await reader.block('finalized');
      if (fin && quantity(fin.number) >= bn) {
        const b = await reader.block(toQuantity(bn));
        if (!b || b.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) fail('REORGED');
        return;
      }
      if (now() > until) fail('FINALITY_TIMEOUT');
      step('awaiting-finality', { blockNumber: bn.toString() }); await sleep(pollMs);
    }
  }

  return Object.freeze({
    /** Buy game entry (1,0|owned skin is chosen at runtime), skin (2,1..20) or Royal (3,21). */
    async buy({ action, sku }) {
      const gen = wallet.state().generation; const account = wallet.assertCurrent(gen);
      const live = () => wallet.assertCurrent(gen, account);
      await api.assertPaidOpen(); step('gates-open');
      if (!sameAddress(api.signedInWallet, account)) fail('NOT_SIGNED_IN');
      const price = deployment.prices[action]; if (price === undefined) fail('BAD_ACTION');
      if (await reader.chainId() !== 1) fail('WRONG_CHAIN');
      // Storage-backed state is re-read at one fresh block: roles configured, published roles match, not paused.
      const ready = await assertPurchaseReady(reader, deployment); step('contract-ready', { block: ready.block.number });
      const authority = ready.roles.admissionAuthority;
      const epoch = await reads.currentEpoch();
      const quote = validateQuote(await api.quote(action, sku), { deployment, wallet: account, action, sku, epoch, nowS: Math.floor(now() / 1000) });
      live(); step('quote-valid', { quoteId: quote.quoteId });
      // RunVerifier's domain is msg.sender, so simulate verification as the ledger itself.
      const ok = await reader.call(deployment.verifier, verifyAdmissionCalldata(quote, authority), 'latest', deployment.arcade)
        .then(r => decodeWords(['bool'], r)[0], () => false);
      if (!ok) fail('ADMISSION_SIGNATURE_INVALID');
      if (await reads.nonceUsed(account, quote.admission.nonce)) fail('ADMISSION_USED');
      const balance = await reads.balance(account);
      if (balance < price) fail('INSUFFICIENT_BALANCE');
      let allowance = await reads.allowance(account);
      if (allowance !== price) {
        live();
        await ask({ kind: 'approve', token: deployment.token, spender: deployment.arcade, amount: price, exact: true, previousAllowance: allowance });
        live();
        const h = await send(account, deployment.token.address, approveCalldata(deployment.arcade, price)); step('approve-sent', { hash: h });
        const r = await waitForReceipt(wallet.request, { hash: h, from: account, sleep, pollMs, deadlineMs: now() + receiptTimeoutMs, now });
        if (r.status === 'reverted') fail('APPROVE_REVERTED');
        live();
        allowance = await reads.allowance(account);
        if (allowance !== price) fail(r.status === 'success' ? 'ALLOWANCE_MISMATCH' : 'APPROVE_REPLACED');
        step('approved', { replaced: r.status !== 'success' });
      }
      live(); await api.assertPaidOpen();
      // Pause or role change between approval and purchase: refuse before simulation and before sending.
      const again = await assertPurchaseReady(reader, deployment);
      if (!sameAddress(again.roles.admissionAuthority, authority)) fail('ROLE_MISMATCH');
      const data = purchaseCalldata(quote);
      try { await reader.call(deployment.arcade, data, 'latest', account); } catch (e) { fail('PURCHASE_SIMULATION_FAILED', e?.code); }
      step('simulated');
      await ask({ kind: 'purchase', action, sku, amount: price, token: deployment.token, ledger: deployment.arcade, split: { jackpot: price / 2n, sink: price / 4n, developer: price / 4n } });
      live();
      const hash = await send(account, deployment.arcade, data); step('purchase-sent', { hash });
      const out = await waitForReceipt(wallet.request, { hash, from: account, sleep, pollMs, deadlineMs: now() + receiptTimeoutMs, now });
      if (out.status === 'reverted') fail('PURCHASE_REVERTED');
      if (out.status !== 'success') {
        // Replaced/dropped: the only truth is whether this admission nonce was consumed on-chain.
        const used = await reads.nonceUsed(account, quote.admission.nonce);
        // A consumed nonce means a replacement purchase landed; its entry is found via the finalized indexer by wallet.
        const e = new ChainError(used ? 'PURCHASE_REPLACED_CONSUMED' : 'PURCHASE_NOT_MINED'); e.nonce = quote.admission.nonce; throw e;
      }
      const log = parsePurchaseLogs(out.receipt, { arcade: deployment.arcade, wallet: account, nonce: quote.admission.nonce });
      if (!log || log.action !== action || log.sku !== sku || (action === ACTION.ENTRY) !== (log.entryId > 0n)) fail('RECEIPT_LOG_MISMATCH');
      step('mined', { hash, blockNumber: quantity(out.receipt.blockNumber).toString() });
      await waitFinalized(out.receipt);
      step('finalized');
      if (action === ACTION.ENTRY) {
        const entryId = log.entryId.toString();
        const e = await reads.entry(log.entryId, 'finalized');
        if (!sameAddress(e.wallet, account) || e.seedCommitment !== quote.admission.seedCommitment.toLowerCase()) fail('ENTRY_MISMATCH');
        // Wait until the API's finalized indexer projection reports the same entry (the runtime admits only from it).
        const until = now() + finalityTimeoutMs;
        for (;;) {
          const v = await api.read('entry', { entryId }).catch(() => null);
          if (v?.status === 'ok' && v.data) {
            if (v.data.entryId !== entryId || !sameAddress(v.data.wallet, account) || v.data.txHash?.toLowerCase() !== hash.toLowerCase()) fail('INDEXER_MISMATCH');
            return Object.freeze({ status: 'finalized', action, sku, entryId, txHash: hash, blockNumber: quantity(out.receipt.blockNumber).toString(), royal: e.royal });
          }
          if (now() > until) fail('INDEXER_TIMEOUT');
          step('awaiting-indexer', { entryId }); await sleep(pollMs);
        }
      }
      const inv = await reads.inventory(account, 'finalized');
      if (action === ACTION.SKIN && !inv.skins.includes(sku)) fail('INVENTORY_MISMATCH');
      if (action === ACTION.ROYAL && !inv.royalActive) fail('INVENTORY_MISMATCH');
      return Object.freeze({ status: 'finalized', action, sku, txHash: hash, blockNumber: quantity(out.receipt.blockNumber).toString(), inventory: inv });
    },
  });
}
