// EIP-6963 multi-injected-provider discovery and a user-initiated wallet session for chain 1.
// Never reads window.ethereum (any extension can overwrite it), never prompts on load.
import { fail, isAddress, quantity } from './abi.mjs';

export const MAINNET_CHAIN_ID = 1;
export const MAINNET_HEX = '0x1';
/** Wallets this client supports. rdns is the EIP-6963 reverse-DNS identifier. */
export const SUPPORTED_WALLETS = Object.freeze({ 'io.metamask': 'MetaMask', 'io.rabby': 'Rabby' });
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ICON = /^data:image\/(svg\+xml|png|webp|jpeg|gif)(;base64)?,/;
const USER_REJECTED = 4001, UNRECOGNIZED_CHAIN = 4902;

/** Map an EIP-1193 provider error to a stable client code (never forwards wallet-supplied messages). */
export function walletErrorCode(e) {
  const c = e?.code;
  if (c === USER_REJECTED || c === 'ACTION_REJECTED') return 'USER_REJECTED';
  if (c === 4100) return 'WALLET_UNAUTHORIZED';
  if (c === 4200) return 'WALLET_UNSUPPORTED_METHOD';
  if (c === 4900 || c === 4901) return 'WALLET_DISCONNECTED';
  if (c === UNRECOGNIZED_CHAIN) return 'CHAIN_NOT_ADDED';
  if (c === -32002) return 'WALLET_REQUEST_PENDING';
  if (e instanceof Error && e.name === 'ChainError') return e.code;
  return 'WALLET_ERROR';
}

/**
 * Validate one eip6963:announceProvider detail. Returns a frozen descriptor or null.
 * Rejects malformed info, unsupported wallets, non-image icons and providers lacking request().
 */
export function validateAnnouncement(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const { info, provider } = detail;
  if (!info || typeof info !== 'object' || !provider || typeof provider.request !== 'function') return null;
  const { uuid, name, icon, rdns } = info;
  if (typeof uuid !== 'string' || !UUID4.test(uuid)) return null;
  if (typeof name !== 'string' || !name.trim() || name.length > 64) return null;
  if (typeof icon !== 'string' || icon.length > 100_000 || !ICON.test(icon)) return null;
  if (typeof rdns !== 'string' || !Object.hasOwn(SUPPORTED_WALLETS, rdns)) return null;
  return Object.freeze({ uuid, name, icon, rdns, label: SUPPORTED_WALLETS[rdns], provider });
}

/**
 * Discover EIP-6963 providers. Spoofing defences:
 *  - only io.metamask / io.rabby are offered, labelled by our own name table;
 *  - an rdns announced by two different provider objects is marked ambiguous and refused, so a later
 *    script cannot impersonate a wallet the user trusts by re-announcing its rdns;
 *  - a uuid re-announced with a different provider object is refused;
 *  - nothing is selected automatically.
 */
export function createProviderRegistry({ target = globalThis.window ?? globalThis, onChange } = {}) {
  if (!target || typeof target.addEventListener !== 'function' || typeof target.dispatchEvent !== 'function') fail('NO_BROWSER_EVENTS');
  const byUuid = new Map(); const byRdns = new Map(); const ambiguous = new Set();
  const handler = (ev) => {
    const d = validateAnnouncement(ev?.detail); if (!d) return;
    const prior = byUuid.get(d.uuid);
    if (prior) { if (prior.provider !== d.provider) { ambiguous.add(d.rdns); onChange?.(); } return; }
    const sameRdns = byRdns.get(d.rdns);
    if (sameRdns && sameRdns.provider !== d.provider) ambiguous.add(d.rdns);
    byUuid.set(d.uuid, d); if (!sameRdns) byRdns.set(d.rdns, d);
    onChange?.();
  };
  target.addEventListener('eip6963:announceProvider', handler);
  const request = () => target.dispatchEvent(new Event('eip6963:requestProvider'));
  request();
  return Object.freeze({
    refresh: request,
    /** Usable wallets, one per rdns. Ambiguous rdns are listed with ambiguous:true and cannot be selected. */
    list: () => [...byRdns.values()].map(d => Object.freeze({ uuid: d.uuid, rdns: d.rdns, label: d.label, name: d.name, icon: d.icon, ambiguous: ambiguous.has(d.rdns) })),
    select(uuid) {
      const d = byUuid.get(uuid); if (!d) fail('WALLET_NOT_FOUND');
      if (ambiguous.has(d.rdns) || byRdns.get(d.rdns) !== d) fail('WALLET_AMBIGUOUS', d.rdns);
      return d;
    },
    close: () => target.removeEventListener('eip6963:announceProvider', handler),
  });
}

/**
 * A wallet session bound to one selected EIP-6963 provider.
 * state: {status:'idle'|'connected'|'wrong-chain'|'disconnected', account, chainId, generation, wallet}
 * `generation` increments on every account, chain or connection change; long operations capture it and
 * call assertCurrent(gen) before each step, so a mid-purchase account switch aborts instead of proceeding.
 */
export function createWalletSession({ registry, onState } = {}) {
  let desc = null, account = null, chainId = null, status = 'idle', generation = 0;
  const listeners = [];
  const emit = () => { generation++; onState?.(state()); };
  const state = () => Object.freeze({ status, account, chainId, generation, wallet: desc && { uuid: desc.uuid, rdns: desc.rdns, label: desc.label } });
  const setChain = (hex) => { try { chainId = Number(quantity(hex)); } catch { chainId = null; } status = account ? (chainId === MAINNET_CHAIN_ID ? 'connected' : 'wrong-chain') : 'disconnected'; };
  const firstAccount = (a) => Array.isArray(a) && a.length && isAddress(a[0]) ? a[0].toLowerCase() : null;
  function detach() {
    for (const [ev, fn] of listeners.splice(0)) { try { (desc.provider.removeListener ?? desc.provider.off)?.call(desc.provider, ev, fn); } catch {} }
  }
  async function req(method, params) {
    if (!desc) fail('WALLET_NOT_CONNECTED');
    try { return await desc.provider.request(params === undefined ? { method } : { method, params }); }
    catch (e) { fail(walletErrorCode(e)); }
  }
  return Object.freeze({
    state,
    get provider() { return desc?.provider ?? null; },
    /** Must be called from a user gesture. Prompts the selected wallet for accounts. */
    async connect(uuid) {
      if (desc) { detach(); desc = null; }
      desc = registry.select(uuid);
      const on = (ev, fn) => { if (typeof desc.provider.on === 'function') { desc.provider.on(ev, fn); listeners.push([ev, fn]); } };
      on('accountsChanged', (a) => { account = firstAccount(a); status = account ? (chainId === 1 ? 'connected' : 'wrong-chain') : 'disconnected'; emit(); });
      on('chainChanged', (c) => { setChain(c); emit(); });
      on('disconnect', () => { account = null; status = 'disconnected'; emit(); });
      const acc = firstAccount(await req('eth_requestAccounts'));
      if (!acc) { detach(); desc = null; fail('NO_ACCOUNT'); }
      account = acc; setChain(await req('eth_chainId')); emit();
      return state();
    },
    /** User-initiated switch to Ethereum mainnet. Never adds a network (mainnet is built in). */
    async switchToMainnet() {
      await req('wallet_switchEthereumChain', [{ chainId: MAINNET_HEX }]);
      setChain(await req('eth_chainId')); emit();
      if (chainId !== MAINNET_CHAIN_ID) fail('WRONG_CHAIN');
      return state();
    },
    /** Local disconnect: forget the provider and account (EIP-1193 has no standard revoke). */
    disconnect() { if (desc) detach(); desc = null; account = null; chainId = null; status = 'disconnected'; emit(); return state(); },
    /** Throws unless still connected to chain 1 with the same account and generation. */
    assertCurrent(gen, expectedAccount) {
      if (status !== 'connected') fail(status === 'wrong-chain' ? 'WRONG_CHAIN' : 'WALLET_NOT_CONNECTED');
      if (gen !== undefined && gen !== generation) fail('ACCOUNT_CHANGED');
      if (expectedAccount && account !== expectedAccount.toLowerCase()) fail('ACCOUNT_CHANGED');
      return account;
    },
    /** Raw request through the selected wallet. */
    request: req,
  });
}
