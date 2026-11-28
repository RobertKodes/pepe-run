// PEPE RUN site panels: wallet, shop (20 permanent skins + Royal), inventory, paid run, verified rankings,
// jackpot/countdown, Hall of Fame, achievements, profile/share and swap. Wired to web/js/chain, web/js/swap
// and services/projections. Rules:
//  - Nothing prompts a wallet on load: discovery is EIP-6963 announcements only; connect() runs on click.
//  - Missing connections render "Not connected"; no figure is shown unless it came from a finalized read.
//  - Paid controls stay disabled unless paidGate() is enabled; the purchase flow re-checks server gates.
import { createProviderRegistry, createWalletSession, createApiClient, loadDeploymentConfig, paidReadiness,
  createPurchaseFlow, createPaidRunClient } from '../chain/index.mjs';
import { createReader, contractReads } from '../chain/contract.mjs';
import { createSwapClient, SWAP_DISCLOSURE, loadSwapPolicy, parseUnits, formatUnits, LIMITS } from '../swap/index.mjs';
import { createLeaderboard, jackpotView, inventoryView, historyView, runsView, achievementsView } from './panels.mjs';
import { ACHIEVEMENTS } from '../../../shared/achievements/index.mjs';
import { readSiteConfig } from './config.mjs';
import { createProjectionClient } from './projections.mjs';
import { paidGate, reasonText } from './gate.mjs';
import { countdown } from './week.mjs';
import { PERMANENT_SKINS, PRICES_IMD, DISCLOSURES, ownedView, ACTION, SKU_ROYAL, SKINS } from './catalog.mjs';
import { shareText, share } from './share.mjs';

export const NOT_CONNECTED = 'Not connected';
const short = (a) => (typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) ? a.slice(0, 6) + '…' + a.slice(-4) : '—');

export function mountApp({ doc = globalThis.document, win = globalThis.window, fetch = globalThis.fetch, nav = globalThis.navigator,
  records, achievements, session, now = () => Date.now(), play = null, WebSocket = win?.WebSocket,
  services = {} } = {}) {
  // `services` replaces external endpoints only (API client, deployment readiness, finalized inventory read, purchase
  // flow); every UI, gate and session-ownership path below stays the real one.
  const $ = (id) => doc.getElementById(id);
  const cfg = readSiteConfig(doc);
  const api = services.api !== undefined ? services.api : (cfg.apiBase ? createApiClient({ base: cfg.apiBase, origin: win.location?.origin, fetch }) : null);
  const proj = createProjectionClient({ base: cfg.apiBase, fetch });
  const live = $('app-live');
  const say = (msg) => { if (live && live.textContent !== msg) live.textContent = msg; };
  let mounted = false; // per-wallet panels and swap state exist only after the whole mount ran
  const st = { wallet: null, readiness: null, deployment: null, inventory: null, gate: null, busy: false, paid: null, epoch: 0, claims: [] };
  // epoch increments whenever the wallet identity becomes invalid; every async continuation compares it.
  const sameAccount = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
  function onWallet(s) {
    const prev = st.wallet;
    const valid = s.status === 'connected';
    const invalidated = !valid || !prev || prev.status !== 'connected' || !sameAccount(prev.account, s.account) || prev.chainId !== s.chainId;
    st.wallet = s;
    if (invalidated) {
      st.epoch++;
      st.readiness = null; st.deployment = null; st.inventory = null; st.claims = [];
      if (session) session.skinId = 0; // equipment came from the old account's inventory
      api?.forget();
      if (play && play.mode === 'paid' && play.paidWallet && !(valid && sameAccount(play.paidWallet, s.account))) {
        play.invalidate(!s.account ? 'WALLET_DISCONNECTED' : s.status === 'wrong-chain' ? 'WRONG_CHAIN' : 'ACCOUNT_CHANGED');
      }
      renderShop();
      if (mounted) { cancelSwap(prev && prev.status === 'connected' ? 'ACCOUNT_CHANGED' : null); loadWalletPanels().catch(() => {}); }
    }
    refreshGate();
  }

  // ---------- static disclosures ----------
  $('disc-split').textContent = DISCLOSURES.split;
  $('disc-royal').textContent = DISCLOSURES.royal;
  $('disc-skins').textContent = DISCLOSURES.skins;
  $('disc-settle').textContent = DISCLOSURES.settlement;
  $('disc-verify').textContent = DISCLOSURES.verification;
  $('disc-swap').textContent = SWAP_DISCLOSURE;
  $('api-status').textContent = cfg.apiBase ? 'Game API: ' + cfg.apiBase : 'Game API: ' + NOT_CONNECTED;

  // ---------- wallet (EIP-6963 discovery only; no request until a click) ----------
  let registry = null, wallet = null;
  try {
    registry = createProviderRegistry({ target: win, onChange: renderWallets });
    wallet = createWalletSession({ registry, onState: onWallet });
  } catch { /* no browser events: wallet stays not connected */ }

  function renderWallets() {
    const list = registry ? registry.list() : [];
    const box = $('wallet-list');
    box.replaceChildren(...list.map((w) => {
      const b = doc.createElement('button');
      b.type = 'button'; b.className = 'chip'; b.textContent = 'Connect ' + w.label + (w.ambiguous ? ' (ambiguous — refused)' : '');
      b.disabled = !!w.ambiguous;
      b.addEventListener('click', () => connect(w.uuid));
      return b;
    }));
    $('wallet-none').hidden = list.length > 0;
  }
  async function connect(uuid) {
    try { say('Connecting wallet…'); await wallet.connect(uuid); say('Wallet connected.'); }
    catch (e) { say('Wallet: ' + reasonText(e.code || 'WALLET_NOT_CONNECTED')); }
    refreshGate();
  }
  $('wallet-switch').addEventListener('click', async () => { try { await wallet.switchToMainnet(); } catch (e) { say(reasonText(e.code)); } refreshGate(); });
  $('wallet-disconnect').addEventListener('click', () => { wallet?.disconnect(); api?.forget(); say('Wallet disconnected locally.'); });

  const readinessOf = services.readiness || (async () => {
    if (!cfg.deploymentUrl) throw Object.assign(new Error(), { code: 'DEPLOYMENT_MISSING' });
    const deploymentConfig = await loadDeploymentConfig(cfg.deploymentUrl, { fetch });
    return paidReadiness({ walletSession: wallet, api, deploymentConfig });
  });
  const inventoryOf = services.inventory || ((account, deployment) => contractReads(createReader(wallet.request), deployment).inventory(account, 'finalized'));
  let gateRun = null;
  async function refreshGate() {
    const ws = st.wallet?.status || 'idle';
    $('wallet-state').textContent = ws === 'connected' ? 'Connected ' + short(st.wallet.account) + ' · Ethereum mainnet'
      : ws === 'wrong-chain' ? 'Connected ' + short(st.wallet.account) + ' · wrong network' : 'Wallet: ' + NOT_CONNECTED;
    $('wallet-switch').hidden = ws !== 'wrong-chain';
    $('wallet-disconnect').hidden = !(ws === 'connected' || ws === 'wrong-chain');
    applyGate();
    if (ws === 'connected' && api && !st.readiness) {
      if (gateRun && gateRun.epoch === st.epoch) return gateRun.p;
      const epoch = st.epoch, account = st.wallet.account;
      const run = (async () => {
        let readiness;
        try { readiness = await readinessOf(account); }
        catch (e) { readiness = { paid: false, reasons: [{ code: e?.code || 'DEPLOYMENT_MISSING' }] }; }
        if (epoch !== st.epoch) return; // late reply for an invalidated wallet: never restores the previous account
        st.readiness = readiness; st.deployment = readiness?.deployment || null;
        let inv = null;
        if (st.deployment) { try { inv = await inventoryOf(account, st.deployment); } catch { inv = null; } }
        if (epoch !== st.epoch) return;
        st.inventory = inv;
        applyGate(); renderShop();
      })();
      gateRun = { epoch, p: run.finally(() => { if (gateRun?.p === run) gateRun = null; }) };
      gateRun.p = run;
      return run;
    }
  }

  function applyGate() {
    st.gate = paidGate({ apiConfigured: !!api, walletStatus: st.wallet?.status, readiness: st.readiness });
    const on = st.gate.enabled && !st.busy;
    for (const el of doc.querySelectorAll('[data-paid]')) { el.disabled = !on; el.setAttribute('aria-disabled', String(!on)); }
    $('paid-reasons').replaceChildren(...st.gate.reasons.map((r) => { const li = doc.createElement('li'); li.textContent = reasonText(r); return li; }));
    $('paid-state').textContent = st.gate.enabled ? 'Paid play available (verified deployment, server gates open).' : 'Paid play unavailable. Free practice is always available.';
  }

  // ---------- shop + inventory ----------
  function renderShop() {
    const view = ownedView(st.inventory);
    $('inv-source').textContent = view.source === 'chain-finalized' ? 'Inventory from finalized Ethereum block.' : 'Inventory: ' + NOT_CONNECTED + ' (Classic only).';
    $('royal-state').textContent = st.inventory ? (view.royal ? 'Royal active this week.' : 'No Royal this week.') : 'Royal: ' + NOT_CONNECTED;
    $('shop').replaceChildren(...PERMANENT_SKINS.map((s) => {
      const li = doc.createElement('li'); li.className = 'skin';
      const name = doc.createElement('span'); name.textContent = s.name + ' · ' + s.priceImd + ' IMD';
      const b = doc.createElement('button'); b.type = 'button'; b.className = 'chip';
      if (view.owned.has(s.id)) { b.textContent = 'Equip'; b.addEventListener('click', () => equip(s.id)); }
      else { b.textContent = 'Buy'; b.dataset.paid = '1'; b.addEventListener('click', () => buy(ACTION.SKIN, s.id)); }
      li.append(name, b); return li;
    }));
    const eq = session ? session.skinId | 0 : 0;
    $('equipped').textContent = 'Equipped: ' + (SKINS[view.owned.has(eq) ? eq : 0].name);
    applyGate();
  }
  function equip(id) { if (play && play.mode === 'paid' && play.describe().phase !== 'ended') { say('Equipment is fixed while a paid run owns the stage.'); return; }
    if (session && ownedView(st.inventory).owned.has(id)) { session.skinId = id; say('Equipped ' + SKINS[id].name + ' (cosmetic).'); renderShop(); } }
  $('equip-classic').addEventListener('click', () => equip(0));

  function makeFlow() {
    if (services.purchase) return { buy: (o) => services.purchase(o) };
    return createPurchaseFlow({ wallet, reader: createReader(wallet.request), deployment: st.deployment, api,
      confirm: (req) => Promise.resolve(win.confirm(req.kind === 'approve' ? 'Approve exactly the purchase price (never unlimited) to the PEPE RUN contract?' : 'Confirm purchase? ' + DISCLOSURES.split)),
      onStep: (s) => say('Purchase: ' + s.step) });
  }
  async function buy(action, sku) {
    if (!st.gate?.enabled || st.busy) { say('Paid play unavailable.'); return null; }
    const epoch = st.epoch, account = st.wallet?.account;
    st.busy = true; applyGate();
    const claim = { action, sku, account }; st.claims.push(claim); renderClaims();
    try {
      const signedIn = await api.signIn({ walletSession: wallet, action, sku, confirm: (r) => Promise.resolve(win.confirm('Sign in with Ethereum?\n\n' + r.message)) });
      if (epoch !== st.epoch) throw Object.assign(new Error(), { code: 'ACCOUNT_CHANGED' });
      if (!signedIn) throw Object.assign(new Error(), { code: 'CANCELLED' });
      const r = await makeFlow().buy({ action, sku });
      if (epoch !== st.epoch) throw Object.assign(new Error(), { code: 'ACCOUNT_CHANGED' }); // late result: never shown for a new account
      say('Purchase finalized.'); st.readiness = null; await refreshGate();
      return r ? { ...r, account } : r;
    } catch (e) { if (epoch === st.epoch || e.code === 'ACCOUNT_CHANGED') say('Purchase stopped: ' + reasonText(e.code)); return null; }
    finally { st.claims = st.claims.filter((c) => c !== claim); renderClaims(); st.busy = false; applyGate(); }
  }
  function renderClaims() { const el = $('paid-claims'); if (el) el.textContent = st.claims.length ? 'Pending: ' + st.claims.length + ' purchase step(s) awaiting wallet/finality.' : ''; }
  $('buy-royal').addEventListener('click', () => buy(ACTION.ROYAL, SKU_ROYAL));
  $('buy-entry').addEventListener('click', async () => {
    if (!play) { say('Paid run unavailable: no play controller.'); return; }
    const r = await buy(ACTION.ENTRY, 0);
    if (!r || r.status !== 'finalized') return;
    if (!sameAccount(r.account, st.wallet?.account) || st.wallet?.status !== 'connected') { say('Paid run not started: wallet changed.'); return; }
    try {
      const client = createPaidRunClient({ api, WebSocket, ...(services.runtime || {}), onState: () => renderPaid() });
      const eq = session ? session.skinId | 0 : 0;
      await play.beginPaid({ client, entryId: r.entryId, requestId: 'entry-' + r.entryId, wallet: r.account, skinId: ownedView(st.inventory).owned.has(eq) ? eq : 0 });
      say('Paid run started on the server. Inputs are timestamped by the server.');
    } catch (e) { say('Paid run could not start: ' + reasonText(e.code)); }
    renderPaid();
  });
  /** Same-wallet SIWE renewal for a live paid run (API README: re-login, then a WS auth frame). */
  async function renew() {
    if (!play || play.mode !== 'paid') return false;
    const ok = await play.renew(async () => {
      const s = await api.signIn({ walletSession: wallet, action: ACTION.ENTRY, sku: 0, confirm: (r) => Promise.resolve(win.confirm('Renew sign-in for this paid run?\n\n' + r.message)) });
      return s ? api.signedInWallet : null;
    });
    say(ok ? 'Sign-in renewed.' : 'Sign-in not renewed.');
    renderPaid(); return ok;
  }
  $('paid-renew').addEventListener('click', renew);
  $('paid-exit').addEventListener('click', () => { if (play?.exitPaid()) say('Back to free practice.'); renderPaid(); });
  function renderPaid(d = play ? play.describe() : null) {
    const run = $('paid-run'), renewB = $('paid-renew'), exitB = $('paid-exit');
    if (!d || d.owner !== 'paid') { run.textContent = ''; renewB.hidden = true; exitB.hidden = true; return; }
    const m = d.distanceMm === null ? '—' : Math.floor(d.distanceMm / 1000) + ' m';
    const royal = d.royal ? (d.royalUsed ? ' · Royal life used' : ' · Royal life available') : '';
    run.textContent = 'Paid run #' + d.entryId + ': ' + d.phase + ' · server distance ' + m + royal + ' · inputs acknowledged ' + d.acked + '/' + d.sent + (d.unacked ? ' (' + d.unacked + ' awaiting ACK)' : '') + (d.message ? ' — ' + d.message : '');
    renewB.hidden = !(d.phase === 'running' || d.phase === 'retrying' || d.phase === 'auth-required');
    exitB.hidden = !(d.phase === 'terminal' || d.phase === 'invalidated' || d.phase === 'failed');
  }

  // ---------- jackpot / countdown / rankings / hall of fame ----------
  function tick() {
    try { const c = countdown(Math.floor(now() / 1000)); $('countdown').textContent = 'Week ' + c.epoch + ': ' + c.text + ' (local clock; the contract decides).'; } catch { /* clock */ }
  }
  tick(); const timer = win.setInterval ? win.setInterval(tick, 1000) : null;

  const board = createLeaderboard(proj, { limit: 10 });
  let jackpotUnit;
  function fill(id, lines) { const el = $(id); if (el) el.replaceChildren(...lines.map((t) => { const li = doc.createElement('li'); li.textContent = t; return li; })); }
  function text(id, t) { const el = $(id); if (el) el.textContent = t; }
  function renderBoard(v) {
    fill('verified', v.lines.slice(0, 50)); text('verified-empty', v.text);
    const more = $('verified-more'); if (more) more.hidden = !v.hasMore;
    $('verified')?.setAttribute?.('data-state', v.state);
  }
  async function loadBoards() {
    const ep = (() => { try { return countdown(Math.floor(now() / 1000)).epoch; } catch { return 0; } })();
    const [jp, lbv, hof, hist] = await Promise.all([proj.read('jackpot'), board.load(ep), proj.read('hallOfFame', { limit: 10 }), proj.read('history', { limit: 10 })]);
    jackpotUnit = (jp.status === 'ok' || jp.status === 'stale') ? jp.data?.tokenUnit : undefined;
    text('jackpot', jackpotView(jp).text);
    renderBoard(lbv);
    const h = historyView(hof, jackpotUnit); fill('hof', h.lines.slice(0, 20)); text('hof-empty', h.text === 'No settled weeks yet.' ? 'No finalized entries yet.' : h.text);
    const hs = historyView(hist, jackpotUnit); fill('history', hs.lines); text('history-state', hs.text);
  }
  $('verified-more')?.addEventListener('click', async () => { renderBoard(await board.more()); });
  // Per-wallet panels (indexed inventory, paid run history, paid achievements). Late replies for another account are dropped.
  let paidAch = null;
  async function loadWalletPanels() {
    const epoch = st.epoch, w = st.wallet;
    if (!w || w.status !== 'connected' || !proj.connected) {
      const nc = { status: 'not-connected' };
      text('inv-indexed', inventoryView(nc).text); fill('runs', []); text('runs-state', runsView(nc).text); paidAch = null; renderAchievements(); return;
    }
    const wallet = w.account;
    const [inv, runs, ach] = await Promise.all([proj.read('inventory', { wallet }), proj.read('entries', { wallet, limit: 20 }), proj.read('achievements', { wallet })]);
    if (epoch !== st.epoch) return;
    text('inv-indexed', inventoryView(inv).text);
    const r = runsView(runs); fill('runs', r.lines); text('runs-state', r.text);
    paidAch = ach; renderAchievements();
  }

  // ---------- achievements (practice = local only, reward none) + profile/share ----------
  function renderAchievements() {
    const v = achievementsView(ACHIEVEMENTS, achievements ? achievements.unlocked : [], paidAch || { status: 'not-connected' });
    $('achievements').replaceChildren(...v.practice.map((a) => {
      const li = doc.createElement('li'); li.className = a.unlocked ? 'got' : 'locked'; li.dataset.mode = 'practice'; li.textContent = a.text; return li;
    }));
    fill('ach-paid', v.paid.map((a) => a.text)); text('ach-paid-state', v.text);
    $('profile-best').textContent = records ? 'Practice best: ' + Math.floor(records.best / 1000) + ' m (local, unverified)' : '';
  }
  $('share').addEventListener('click', async () => { say('Share: ' + await share(shareText({ mode: 'practice', distanceMm: records?.best || 0 }), nav)); });

  // ---------- swap (policy -> eligibility -> live quote -> capped simulation -> explicit confirm -> receipt check) ----------
  // No policy ships: without a published, valid policy the swap stays unavailable and no quote control is enabled.
  const sw = { policy: null, client: null, quote: null, epoch: 0, busy: false, policyRun: null };
  const policyOf = services.swapPolicy || (() => loadSwapPolicy({ url: cfg.swapPolicyUrl, apiBase: cfg.apiBase, fetch }));
  const val = (id) => { const el = $(id); return el && typeof el.value === 'string' ? el.value.trim() : ''; };
  function swapControls() {
    const ready = !!sw.client && !sw.busy;
    for (const id of ['swap-quote']) { const el = $(id); if (el) el.disabled = !ready; }
    const ex = $('swap-exec'); if (ex) ex.disabled = !(ready && sw.quote && sw.client.quoteStatus(sw.quote) === 'live');
  }
  function renderQuote() {
    const q = sw.quote, el = $('swap-quote-view');
    if (!el) return;
    if (!q || !sw.client) { el.textContent = ''; swapControls(); return; }
    const live = sw.client.quoteStatus(q) === 'live';
    const left = Math.max(0, Math.ceil((q.expiresAtMs - now()) / 1000));
    el.textContent = (live ? 'Live quote' : 'Stale quote — request a new one') + ' at block ' + q.block.number + ': ' + formatUnits(q.amountOut) + ' IMD for '
      + formatUnits(q.amountIn) + ' ETH (max ' + formatUnits(q.maxIn) + ' ETH at ' + q.slippageBps + ' bps; your cap ' + formatUnits(q.maxEth) + ' ETH; deadline '
      + new Date(Number(q.deadline) * 1000).toISOString() + ')' + (live ? ' · expires in ' + left + ' s' : '');
    el.dataset.state = live ? 'live' : 'stale';
    swapControls();
  }
  function cancelSwap(reason) {
    sw.epoch++; sw.client = null; sw.busy = false;
    const had = !!sw.quote; sw.quote = null; renderQuote();
    if (reason && had) text('swap-step', 'Swap cancelled: ' + reasonText(reason));
    swapStatus();
  }
  async function swapStatus() {
    const epoch = sw.epoch;
    if (!sw.policyRun) sw.policyRun = Promise.resolve().then(policyOf).catch(() => ({ status: 'unreachable', reasons: ['SWAP_POLICY_UNREACHABLE'], policy: null, public: null }));
    const pol = await sw.policyRun;
    if (epoch !== sw.epoch) return;
    sw.policy = pol;
    text('swap-policy', pol.status === 'loaded' ? 'Swap policy ' + pol.public.approvalRef + (pol.public.enabled ? '' : ' (disabled)') + ' · max slippage ' + pol.public.limits.maxSlippageBps
      + ' bps · max deadline ' + pol.public.limits.maxDeadlineS + ' s' : 'Swap policy: ' + (pol.reasons || ['SWAP_POLICY_MISSING']).map(reasonText).join(' '));
    if (!wallet || st.wallet?.status !== 'connected') { sw.client = null; text('swap-state', 'Swap: ' + NOT_CONNECTED); swapControls(); return; }
    try {
      const client = createSwapClient({ wallet: services.swapWallet || wallet, policy: pol.policy, now, ...(services.swapClient || {}), onStep: (k, d) => { if (epoch === sw.epoch) text('swap-step', 'Swap: ' + k + (d?.hash ? ' ' + d.hash : '')); } });
      const r = await client.readiness();
      if (epoch !== sw.epoch) return;
      sw.client = r.available ? client : null;
      text('swap-state', r.available ? 'Swap ready (live quotes only; nothing is pre-filled).' : 'Swap unavailable: ' + [...new Set([...(pol.reasons || []), ...r.reasons])].map(reasonText).join(' '));
    } catch (e) { if (epoch === sw.epoch) { sw.client = null; text('swap-state', 'Swap unavailable: ' + reasonText(e.code)); } }
    swapControls();
  }
  async function swapQuote() {
    if (!sw.client || sw.busy) return null;
    const epoch = sw.epoch, lim = sw.policy?.public?.limits || LIMITS;
    sw.busy = true; swapControls();
    try {
      if (!val('swap-max-eth')) throw Object.assign(new Error(), { code: 'MAX_ETH_REQUIRED' });
      const amountOut = parseUnits(val('swap-amount'), 18);
      let maxEth; try { maxEth = parseUnits(val('swap-max-eth'), 18); } catch { throw Object.assign(new Error(), { code: 'MAX_ETH_REQUIRED' }); }
      const slippageBps = Number(val('swap-slippage') || LIMITS.defaultSlippageBps), deadlineS = Number(val('swap-deadline') || LIMITS.defaultDeadlineS);
      if (amountOut <= 0n || amountOut > (lim.maxAmountOut ?? LIMITS.maxAmountOut)) throw Object.assign(new Error(), { code: 'BAD_AMOUNT' });
      if (maxEth <= 0n) throw Object.assign(new Error(), { code: 'MAX_ETH_REQUIRED' });
      if (!Number.isInteger(slippageBps) || slippageBps < LIMITS.minSlippageBps || slippageBps > lim.maxSlippageBps) throw Object.assign(new Error(), { code: 'BAD_SLIPPAGE' });
      if (!Number.isInteger(deadlineS) || deadlineS < LIMITS.minDeadlineS || deadlineS > lim.maxDeadlineS) throw Object.assign(new Error(), { code: 'BAD_DEADLINE' });
      const q = await sw.client.quote({ amountOut, maxEth, slippageBps, deadlineS });
      if (epoch !== sw.epoch) return null;
      sw.quote = q; text('swap-step', ''); text('swap-result', '');
      return q;
    } catch (e) { if (epoch === sw.epoch) { sw.quote = null; text('swap-step', 'Quote refused: ' + reasonText(e.code)); } return null; }
    finally { if (epoch === sw.epoch) { sw.busy = false; renderQuote(); } }
  }
  async function swapExecute() {
    const q = sw.quote, client = sw.client;
    if (!q || !client || sw.busy) return null;
    const epoch = sw.epoch;
    if (client.quoteStatus(q) !== 'live') { text('swap-step', 'Swap refused: ' + reasonText('STALE_QUOTE')); renderQuote(); return null; }
    sw.busy = true; swapControls();
    try {
      const out = await client.execute(q, { confirm: (d) => Promise.resolve(epoch === sw.epoch && win.confirm('Confirm swap on Uniswap v4?\n\nReceive exactly ' + formatUnits(d.amountOut)
        + ' IMD at ' + short(d.recipient) + '\nPay at most ' + formatUnits(d.maxEth) + ' ETH (quoted ' + formatUnits(d.quotedEth) + ' ETH, ' + d.slippageBps + ' bps); unused ETH refunded to '
        + short(d.refundTo) + '\nDeadline ' + new Date(Number(d.deadline) * 1000).toISOString() + ' · quote block ' + d.quoteBlock + '\n\n' + d.disclosure) === true) });
      if (epoch !== sw.epoch) return null;
      sw.quote = null;
      text('swap-result', 'Swap verified from receipt in block ' + out.blockNumber + ': received ' + formatUnits(out.amountOut) + ' IMD, paid ' + formatUnits(out.paid) + ' ETH, refunded ' + formatUnits(out.refunded) + ' ETH. Tx ' + out.hash);
      text('swap-step', 'Swap: done');
      return out;
    } catch (e) { if (epoch === sw.epoch) { text('swap-step', 'Swap stopped: ' + reasonText(e.code)); if (e.code === 'STALE_QUOTE' || e.code === 'ACCOUNT_CHANGED') sw.quote = null; } return null; }
    finally { if (epoch === sw.epoch) { sw.busy = false; renderQuote(); } }
  }
  $('swap-check').addEventListener('click', swapStatus);
  $('swap-quote')?.addEventListener('click', swapQuote);
  $('swap-exec')?.addEventListener('click', swapExecute);
  const quoteTimer = win.setInterval ? win.setInterval(() => { if (sw.quote) renderQuote(); }, 1000) : null;

  renderWallets(); refreshGate(); renderShop(); renderAchievements(); loadBoards().catch(() => {}); loadWalletPanels().catch(() => {}); swapStatus();
  renderPaid();
  mounted = true;
  return Object.freeze({ state: st, refresh: () => { renderAchievements(); }, renderPaid, renew, buy,
    boards: loadBoards, walletPanels: loadWalletPanels, swap: Object.freeze({ status: swapStatus, quote: swapQuote, execute: swapExecute, render: renderQuote, get state() { return { quote: sw.quote, ready: !!sw.client, policy: sw.policy, epoch: sw.epoch }; } }),
    close: () => { if (timer) win.clearInterval(timer); if (quoteTimer) win.clearInterval(quoteTimer); registry?.close(); } });
}

// ======================================================================================================
// Play ownership: exactly one owner of the stage at a time.
//  - 'practice': the local PracticeSession simulates, scores locally and stores local records only.
//  - 'paid': the server runtime is authoritative. The browser never steps the engine, never scores, and
//    never shows a figure it did not receive in a whitelisted server snapshot. Keyboard and trusted touch
//    edges go to createPaidRunClient (seq/ACK retry, reconnect generation) and nowhere else.
// Practice is not ticked, cannot be started or resumed and records nothing while the paid owner is active.
// There is no pause, free life, invented tick or silent fallback to practice: leaving paid mode is a click.
// ======================================================================================================
export const RUN_STATUS = Object.freeze(['active', 'disconnected', 'finished', 'expired', 'invalidated', 'fenced', 'dead', 'terminal']);
const TERMINAL_STATUS = new Set(['finished', 'expired', 'invalidated', 'fenced', 'dead', 'terminal']);
const TERMINAL_CODES = new Set(['SESSION_NOT_LIVE', 'RUN_TERMINAL', 'RUN_FINISHED', 'SESSION_EXPIRED', 'RUN_EXPIRED', 'CUTOFF_PASSED', 'ENTRY_CUTOFF', 'RECONNECT_EXHAUSTED', 'GRACE_EXPIRED', 'NOT_FOUND']);
const RETRY_CODES = new Set(['RUNTIME_TIMEOUT', 'INPUT_NOT_ACKNOWLEDGED', 'RUNTIME_BEHIND']);
const TRANSPORT_CODES = new Set(['WS_CLOSED', 'WS_UNAVAILABLE', 'WS_PROTOCOL']);
const AUTH_CODES = new Set(['UNAUTHENTICATED', 'NOT_SIGNED_IN', 'CSRF_INVALID']);
const MAX_OBSTACLES = 64;
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const BITS = [[1, 'jump'], [2, 'duck']];

/** Validate and whitelist an authoritative runtime snapshot. Anything malformed, stale or foreign is refused (null). */
export function validRuntimeSnapshot(s, { sessionId = null, generation = null, minTick = -1 } = {}) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  if (sessionId !== null && s.sessionId !== undefined && s.sessionId !== sessionId) return null;
  if (!Number.isSafeInteger(s.tick) || s.tick < 0 || s.tick < minTick) return null;
  if (!Number.isSafeInteger(s.generation) || (generation !== null && s.generation !== generation)) return null;
  if (typeof s.alive !== 'boolean' || !fin(s.distanceMm) || s.distanceMm < 0 || !fin(s.speedMmPerSec) || !fin(s.heightPx)) return null;
  if (!Array.isArray(s.obstacles) || s.obstacles.length > MAX_OBSTACLES) return null;
  const obstacles = [];
  for (const o of s.obstacles) {
    if (!o || typeof o !== 'object' || !(Number.isSafeInteger(o.id) || typeof o.id === 'string') || typeof o.kind !== 'string') return null;
    if (![o.xPx, o.widthPx, o.bottomPx, o.heightPx].every(fin)) return null;
    obstacles.push({ id: o.id, kind: o.kind.slice(0, 32), xPx: o.xPx, widthPx: o.widthPx, bottomPx: o.bottomPx, heightPx: o.heightPx });
  }
  const status = RUN_STATUS.includes(s.status) ? s.status : (s.alive ? 'active' : 'dead');
  return Object.freeze({ tick: s.tick, generation: s.generation, status, distanceMm: s.distanceMm, speedMmPerSec: s.speedMmPerSec,
    heightPx: s.heightPx, ducking: s.ducking === true, alive: s.alive, royal: s.royal === true,
    livesLeft: Number.isSafeInteger(s.livesLeft) ? s.livesLeft : 0, royalUsed: s.royalUsed === true,
    lastSeq: Number.isSafeInteger(s.lastSeq) ? s.lastSeq : null, cutoffAtMs: fin(s.cutoffAtMs) ? s.cutoffAtMs : null, obstacles });
}

const RESULT_TEXT = Object.freeze({
  finished: 'Runtime result: finished. Not yet independently verified, accepted on chain or paid out.',
  expired: 'Runtime result: expired. No score for this entry.',
  invalidated: 'Runtime result: invalidated by the runtime. No score for this entry.',
  verified: 'Independent verification attested this score. Not yet relayed or accepted on chain.',
  relayed: 'Score receipt relayed on chain; awaiting finality.',
  accepted: 'Score accepted on chain (finalized). Winner is decided by the contract at the weekly close.',
  disputed: 'Score disputed; verification is not complete.',
});
/** Whitelisted, display-only view of a runtime `result` reply. */
export function resultView(r) {
  if (!r || typeof r !== 'object' || typeof r.state !== 'string') return null;
  const state = r.state.replace(/[^a-z_-]/gi, '').slice(0, 24);
  const m = fin(r.distanceMm) && r.distanceMm >= 0 ? Math.floor(r.distanceMm / 1000) : null;
  return Object.freeze({ state, distanceM: m, royalUsed: r.royalUsed === true,
    text: (RESULT_TEXT[state] || 'Runtime result: ' + state + '. Verification status unknown.') + (m === null ? '' : ' Server distance ' + m + ' m.') });
}

/**
 * @param o.practice  PracticeSession
 * @param o.controls  ControlState used by practice
 * @param o.audio     GameAudio (onGameEvent / updateWorld)
 * @param o.worldOf   distanceMm -> world id (render.worldIdAt bound to media metadata)
 * @param o.Feed      RuntimeViewFeed constructor (session.mjs)
 * @param o.mono      monotonic clock (performance.now)
 * @param o.wall      wall clock (Date.now) for the server cutoff
 */
export function createPlayController({ practice, controls, audio = null, worldOf = () => null, Feed, mono = () => globalThis.performance.now(),
  wall = () => Date.now(), setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout, snapshotMs = 1000, retryMs = 250,
  maxRetries = 3, resultRetries = 5, onChange = () => {} } = {}) {
  if (!practice || !controls || typeof Feed !== 'function') throw new Error('play controller needs practice, controls and a view feed');
  let mode = 'practice', link = 0, p = null;
  // Native dispatch can checkpoint microtasks between listeners. Trust belongs
  // to this event and is checked synchronously at the input edge.
  const consumedEvents = new WeakSet();
  function acceptEvent(event, types) {
    if (event?.isTrusted !== true || !event.eventPhase || !types.includes(event.type) || consumedEvents.has(event)) return false;
    consumedEvents.add(event);
    return true;
  }
  const changed = () => { try { onChange(api()); } catch { /* UI */ } };
  const cue = (t, d) => { try { audio?.onGameEvent(t, d); } catch { /* audio is optional */ } };

  function stopTimers() { if (!p) return; for (const k of ['pollT', 'retryT', 'resultT']) if (p[k]) { clearTimer(p[k]); p[k] = null; } }
  const live = () => p && (p.phase === 'running' || p.phase === 'retrying');
  const set = (phase, message) => { if (!p) return; p.phase = phase; if (message !== undefined) p.message = message; changed(); };
  const current = (g) => p && g === link;

  // ---------- inputs ----------
  function edge(bit, kind) {
    const name = BITS.find(([b]) => b === bit)[1];
    if (kind === 'start') {
      if (!live() || p.renewing || p.cutoff || p.hidden) { p.dropped++; changed(); return; }
      p.sentHeld |= bit;
    } else {
      if (!(p.sentHeld & bit)) return;
      p.sentHeld &= ~bit;
      if (!live() || p.renewing) { p.pendingEnd |= bit; return; } // sent after reconnect/renewal so every start has its end
    }
    send(name + '_' + kind);
  }
  function send(action) {
    const g = link, c = p.client;
    const clientTick = p.lastSnap ? p.lastSnap.tick : 0; // the last authoritative tick; the server assigns the real one
    p.sent++;
    c.input(action, clientTick).then(() => { if (current(g)) { p.acked = c.state().lastAckedSeq; if (p.phase === 'retrying') set('running', ''); else changed(); } },
      (e) => { if (current(g)) failure(e, 'input'); });
  }
  function flushPendingEnds() {
    if (!p || !live() || p.renewing) return;
    const bits = p.pendingEnd; p.pendingEnd = 0;
    for (const [b, n] of BITS) if (bits & b) send(n + '_end');
  }
  function paidPress(id, bits) {
    if (p.idsOf.has(id)) return;
    p.idsOf.set(id, bits);
    for (const [b] of BITS) if (bits & b) { const s = p.held.get(b); if (!s.size) edge(b, 'start'); s.add(id); }
  }
  function paidRelease(id) {
    const bits = p.idsOf.get(id); if (bits === undefined) return;
    p.idsOf.delete(id);
    for (const [b] of BITS) if (bits & b) { const s = p.held.get(b); s.delete(id); if (!s.size) edge(b, 'end'); }
  }
  function paidReleaseAll() { for (const id of [...p.idsOf.keys()]) paidRelease(id); }

  /** ControlState-compatible router handed to bindControls: practice gets its ControlState, paid gets edges. */
  const routed = {
    get held() { return controls.held; },
    press(id, bit, event) {
      if (mode === 'practice') return controls.press(id, bit);
      if (!p || !acceptEvent(event, ['keydown', 'pointerdown'])) return false;
      paidPress(id, bit);
    },
    release(id, event) {
      if (mode === 'practice') return controls.release(id);
      if (!p || !acceptEvent(event, ['keyup', 'pointerup', 'pointercancel', 'lostpointercapture'])) return false;
      paidRelease(id);
    },
    releaseAll(event) {
      controls.releaseAll();
      if (mode === 'paid' && p && acceptEvent(event, ['blur'])) paidReleaseAll();
    },
  };

  // ---------- errors / recovery ----------
  function failure(e, where) {
    const code = e?.code || 'RUNTIME_ERROR';
    if (!p || p.phase === 'terminal' || p.phase === 'invalidated' || p.phase === 'ended') return;
    if (code === 'RUN_NOT_ACTIVE' && (p.phase === 'reconnecting' || p.renewing)) return;
    if (code === 'STALE_GENERATION' || code === 'RUNTIME_BAD_RESPONSE') { p.rejected++; return terminal('Runtime reply refused (' + code + ').'); }
    if (TERMINAL_CODES.has(code)) return terminal();
    if (AUTH_CODES.has(code)) { p.authLost = true; return set('auth-required', 'Sign-in expired or suspended: renew with the same wallet to keep controlling this run. The server run continues meanwhile.'); }
    if (TRANSPORT_CODES.has(code) || code === 'RUN_NOT_ACTIVE') return reconnect();
    if (RETRY_CODES.has(code)) {
      if (where === 'snapshot' && code !== 'RUNTIME_BEHIND') return; // the next poll is the retry
      return scheduleRetry();
    }
    p.message = 'Paid run: ' + reasonText(code); changed();
  }
  function scheduleRetry() {
    if (p.retryT) return;
    if (p.retries >= maxRetries) { p.retries = 0; return reconnect(); }
    p.retries++; set('retrying', 'Input not yet acknowledged by the server; retrying the same inputs.');
    const g = link;
    p.retryT = setTimer(() => {
      if (!current(g)) return; p.retryT = null;
      p.client.retry().then(() => { if (current(g)) { p.retries = 0; p.acked = p.client.state().lastAckedSeq; set('running', ''); flushPendingEnds(); } },
        (e) => { if (current(g)) failure(e, 'retry'); });
    }, retryMs);
  }
  function reconnect() {
    if (p.reconnecting || p.phase === 'terminal') return p.reconnecting;
    const g = link;
    if (p.retryT) { clearTimer(p.retryT); p.retryT = null; }
    set('reconnecting', 'Connection lost: reconnecting once. The server run keeps going; this is not a pause.');
    p.reconnecting = p.client.reconnect().then((r) => {
      if (!current(g)) return;
      p.reconnecting = null;
      if (p.client.state().status === 'terminal') return terminal();
      p.generation = p.client.generation; p.lastSnap = null; // tick order restarts at the new generation's first snapshot
      p.retries = 0; p.acked = p.client.state().lastAckedSeq;
      set('running', 'Reconnected (generation ' + p.generation + ').');
      if (r?.snapshot) applySnapshot(r.snapshot, g);
      flushPendingEnds(); poll();
    }, (e) => {
      if (!current(g)) return;
      p.reconnecting = null;
      terminal('Reconnect refused (' + reasonText(e?.code) + ').');
    });
    return p.reconnecting;
  }

  // ---------- snapshots ----------
  function applySnapshot(raw, g) {
    if (!current(g)) return false;
    const v = validRuntimeSnapshot(raw, { sessionId: p.sessionId, generation: p.client.generation, minTick: p.lastSnap ? p.lastSnap.tick : -1 });
    if (!v) { p.rejected++; changed(); return false; }
    const before = p.lastSnap;
    p.lastSnap = v; p.snapshots++;
    p.feed.push(v, mono()); p.pushedAt = mono();
    if (audio) { const w = worldOf(v.distanceMm); if (w != null) try { audio.updateWorld(w); } catch { /* audio */ } }
    if (before && v.alive && (v.livesLeft < before.livesLeft || (v.royalUsed && !before.royalUsed))) cue('revive', { livesLeft: v.livesLeft });
    if (!v.alive || TERMINAL_STATUS.has(v.status)) terminal();
    else changed();
    return true;
  }
  function poll() {
    if (!p || p.pollT) return;
    const g = link;
    p.pollT = setTimer(() => {
      if (!current(g)) return; p.pollT = null;
      if (!live() || p.renewing) { if (p.phase !== 'terminal' && p.phase !== 'invalidated' && p.phase !== 'ended') poll(); return; }
      checkCutoff();
      p.client.snapshot().then((s) => { if (current(g)) { applySnapshot(s, g); if (live()) poll(); } },
        (e) => { if (!current(g)) return; failure(e, 'snapshot'); if (live()) poll(); });
    }, snapshotMs);
  }
  function checkCutoff() {
    const c = p.client.state().cutoffAtMs;
    if (!p.cutoff && fin(c) && c > 0 && wall() >= c) {
      p.cutoff = true; paidReleaseAll();
      p.message = 'Entry cutoff reached: no further inputs are sent; the runtime seals this run.'; changed();
    }
  }

  // ---------- terminal / result ----------
  function terminal(message) {
    if (!p || p.phase === 'terminal' || p.phase === 'invalidated' || p.phase === 'ended') return;
    stopTimers(); paidReleaseAll(); p.pendingEnd = 0;
    set('terminal', message || 'Run over. Fetching the authoritative runtime result…');
    cue('death', { newBest: false });
    fetchResult(link, 0);
  }
  function fetchResult(g, attempt) {
    p.client.result().then((r) => {
      if (!current(g)) return;
      const v = resultView(r);
      if (!v) throw Object.assign(new Error(), { code: 'RUNTIME_BAD_RESPONSE' });
      if (v.state === 'active' || v.state === 'running' || v.state === 'disconnected') throw Object.assign(new Error(), { code: 'RESULT_PENDING' });
      p.result = v; p.message = v.text; changed();
    }).catch((e) => {
      if (!current(g)) return;
      if (attempt + 1 >= resultRetries) { p.message = 'Runtime result unavailable (' + reasonText(e?.code) + '). Nothing is shown until the server reports it.'; changed(); return; }
      p.message = 'Waiting for the runtime result…'; changed();
      p.resultT = setTimer(() => { if (current(g)) { p.resultT = null; fetchResult(g, attempt + 1); } }, retryMs * (attempt + 1));
    });
  }

  // ---------- lifecycle ----------
  async function beginPaid({ client, entryId, requestId, wallet, skinId = 0 }) {
    if (mode === 'paid' && p && p.phase !== 'terminal' && p.phase !== 'invalidated' && p.phase !== 'ended') throw Object.assign(new Error('paid run already owns the stage'), { code: 'RUN_ALREADY_BOUND' });
    // practice yields the stage: frozen, controls released, nothing recorded
    try { practice.pause('paid'); } catch { /* not running */ }
    controls.releaseAll();
    if (p) { stopTimers(); try { p.client.close(); } catch { /* old */ } }
    const g = ++link;
    mode = 'paid';
    p = { client, entryId, requestId, wallet: typeof wallet === 'string' ? wallet.toLowerCase() : null, feed: new Feed({ skinId }), phase: 'starting', message: 'Starting paid run on the server…',
      sessionId: null, generation: null, lastSnap: null, pushedAt: 0, held: new Map(BITS.map(([b]) => [b, new Set()])), idsOf: new Map(),
      sentHeld: 0, pendingEnd: 0, sent: 0, acked: 0, dropped: 0, rejected: 0, snapshots: 0, retries: 0, cutoff: false, hidden: false,
      renewing: false, authLost: false, reconnecting: null, result: null, pollT: null, retryT: null, resultT: null };
    changed();
    let r;
    try { r = await client.start({ entryId, requestId }); }
    catch (e) { if (current(g)) { set('failed', 'Paid run could not start: ' + reasonText(e?.code)); } throw e; }
    if (!current(g)) return null;
    if (client.state().status === 'terminal') { terminal(); return r; }
    p.sessionId = r.sessionId; p.generation = client.generation;
    cue('start', {});
    set('running', 'Paid run live. Inputs are timestamped by the server; the score is the server’s.');
    if (r.snapshot) applySnapshot(r.snapshot, g);
    poll();
    return r;
  }
  /** Wallet account/chain/disconnect: this page stops controlling the run. Late replies are discarded. */
  function invalidate(reason = 'WALLET_CHANGED') {
    if (mode !== 'paid' || !p) return false;
    if (p.phase === 'ended') return false;
    link++; stopTimers();
    try { p.client.close(); } catch { /* closed */ }
    p.idsOf.clear(); for (const s of p.held.values()) s.clear(); p.sentHeld = 0; p.pendingEnd = 0;
    p.phase = 'invalidated';
    p.message = 'Wallet changed or disconnected (' + String(reason).replace(/[^A-Z_]/g, '') + '): this page no longer controls the paid run. Runtime rules still apply on the server; nothing here grants a pause or a life.';
    changed();
    return true;
  }
  /** Same-wallet SIWE renewal: finish pending inputs, sign in again, re-auth this socket. */
  async function renew(signIn) {
    if (mode !== 'paid' || !p || !(live() || p.phase === 'auth-required')) return false;
    const g = link, c = p.client;
    p.renewing = true; changed();
    try {
      if (c.state().unacked && c.state().status === 'running') await c.retry().catch(() => {});
      if (!current(g)) return false;
      const who = await signIn();
      if (!current(g)) return false;
      if (!who || typeof who !== 'string' || who.toLowerCase() !== p.wallet) { invalidate('WALLET_CHANGED'); return false; }
      await c.reauth();
      if (!current(g)) return false;
      p.renewing = false; p.authLost = false;
      set('running', 'Sign-in renewed for the same wallet; the run, generation and Royal state are unchanged.');
      flushPendingEnds(); poll();
      return true;
    } catch (e) {
      if (!current(g)) return false;
      p.renewing = false; failure(e, 'renew'); return false;
    } finally { if (current(g) && p) p.renewing = false; }
  }
  function visibility(hidden) {
    if (mode === 'practice') { if (hidden) practice.pause('hidden'); return; }
    if (!p) return;
    p.hidden = !!hidden;
    if (hidden) { paidReleaseAll(); if (live()) { p.message = 'Tab hidden: the paid run keeps running on the server. Hiding is not a pause and grants no life.'; changed(); } return; }
    if (live() && p.client.state().status === 'disconnected') reconnect();
    else if (live()) { if (p.pollT) { clearTimer(p.pollT); p.pollT = null; } snapshotNow(); }
  }
  function snapshotNow() {
    const g = link;
    p.client.snapshot().then((s) => { if (current(g)) { applySnapshot(s, g); if (live()) poll(); } }, (e) => { if (current(g)) { failure(e, 'snapshot'); if (live()) poll(); } });
  }
  /** Explicit return to practice (only after the paid run is terminal, failed or invalidated). */
  function exitPaid() {
    if (mode !== 'paid') return false;
    if (p && (live() || p.phase === 'starting' || p.phase === 'reconnecting' || p.phase === 'auth-required')) return false;
    link++; stopTimers(); try { p?.client.close(); } catch { /* closed */ }
    if (p) p.phase = 'ended';
    mode = 'practice'; controls.releaseAll(); cue('menu', {});
    changed();
    return true;
  }

  // ---------- frame / actions from main.mjs ----------
  function frame(t) {
    if (mode === 'practice') {
      const ticks = practice.frame(t);
      return { owner: 'practice', ticks, view: practice.view(), phase: practice.phase };
    }
    practice.lastNow = t; // practice clock does not accrue time while paid owns the stage
    if (p && live()) checkCutoff();
    const alpha = p && p.pushedAt ? Math.min(1, Math.max(0, (t - p.pushedAt) / snapshotMs)) : 1;
    const view = p ? p.feed.view(alpha, t) : null;
    return { owner: 'paid', ticks: 0, view, phase: p && p.phase === 'terminal' ? 'dead' : (view && view.alive === false ? 'dead' : 'running') };
  }
  /** bindControls onAction. Paid: inputs are never consumed by practice; start/pause are not paid operations. */
  function onAction(action, nowMs) {
    if (mode === 'practice') {
      if (action === 'input') return practice.input(nowMs);
      if (action === 'start') return practice.primary(nowMs);
      if (action === 'pause') return practice.togglePause(nowMs);
      return undefined;
    }
    if (action === 'input') return false;
    if (action === 'pause' && p) { p.message = 'Paid runs cannot be paused; the server clock keeps running.'; changed(); }
    return undefined;
  }
  function primary(nowMs) { if (mode === 'practice') return practice.primary(nowMs); return exitPaid(); }
  function pauseButton() { if (mode === 'practice') return practice.pause('user'); onAction('pause'); return false; }

  function describe() {
    if (mode === 'practice') return Object.freeze({ owner: 'practice', phase: practice.phase });
    const c = p.client.state();
    return Object.freeze({ owner: 'paid', phase: p.phase, message: p.message, entryId: p.entryId, sessionId: p.sessionId, generation: c.generation,
      royal: p.lastSnap ? p.lastSnap.royal : c.royal, royalUsed: p.lastSnap ? p.lastSnap.royalUsed : false, livesLeft: p.lastSnap ? p.lastSnap.livesLeft : null,
      tick: p.lastSnap ? p.lastSnap.tick : null, distanceMm: p.lastSnap ? p.lastSnap.distanceMm : null, speedMmPerSec: p.lastSnap ? p.lastSnap.speedMmPerSec : null,
      transport: c.status, sent: p.sent, acked: c.lastAckedSeq, unacked: c.unacked, dropped: p.dropped, rejected: p.rejected, snapshots: p.snapshots,
      cutoff: p.cutoff, renewing: p.renewing, result: p.result });
  }
  function api() { return describe(); }
  return Object.freeze({ controls: routed, get mode() { return mode; }, describe, frame, onAction, primary, pauseButton,
    beginPaid, invalidate, renew, visibility, exitPaid, get paidWallet() { return p && mode === 'paid' ? p.wallet : null; } });
}
