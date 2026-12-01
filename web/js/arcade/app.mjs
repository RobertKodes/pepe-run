// PEPE RUN arcade layer: wallet, live jackpot, leaderboards, shop, profile and the jackpot-run flow.
// The stage itself (canvas, engine loop, overlay) belongs to main.mjs and is driven through `game`.
import { keccak256, personalSignPayload, encodeCall, decodeWords, isHex, quantity, checksumAddress } from '../chain/abi.mjs';
import { createProviderRegistry, createWalletSession, walletErrorCode } from '../chain/provider.mjs';
import { createReader, verifyDeployment, contractReads, ACTION, SINK, DEV } from '../chain/contract.mjs';
import { purchaseCalldata, approveCalldata, waitForReceipt, parsePurchaseLogs } from '../chain/purchase.mjs';
import { encodeInputs } from '../../../game/replay-codec.mjs';
import { formatMeters } from '../hud.mjs';
import { createApi, errorText, ApiError } from './api.mjs';

const SKIN_NAMES = ['Classic', 'Ninja', 'Cyber', 'Illuminati', 'Dragon', 'Pirate', 'Astronaut', 'Viking', 'Wizard', 'Punk',
  'Zombie', 'Pharaoh', 'Knight', 'Robot', 'Skater', 'Magma', 'Frost', 'Phantom', 'Diamond', 'Tycoon', 'Samurai'];
const ROYAL_ROW = 21;
const UNIT = 10n ** 18n;
const PRICE = Object.freeze({ [ACTION.ENTRY]: 1n * UNIT, [ACTION.SKIN]: 5n * UNIT, [ACTION.ROYAL]: 10n * UNIT });
const DEV_WALLET_UUID = '00000000-0000-4000-8000-0000000000de';
const KEYS = Object.freeze({ skin: 'peperun.skin.v1', wallet: 'peperun.wallet.v1', name: 'peperun.name.v1', pending: 'peperun.pending.v1' });

const short = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
/** 18-decimal token amount as a short decimal string (at most 2 decimals, never rounded up). */
export function formatImd(wei) {
  const v = BigInt(wei);
  const whole = v / UNIT, cents = (v % UNIT) / (UNIT / 100n);
  const frac = cents === 0n ? '' : '.' + cents.toString().padStart(2, '0').replace(/0$/, '');
  return whole.toLocaleString('en-US') + frac;
}
export function formatCountdown(ms) {
  if (!(ms > 0)) return '0:00:00';
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  const hms = h + ':' + String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  return d > 0 ? d + 'd ' + hms : hms;
}

export function mountArcade({ doc, win, game, sprites, storage, fetch, services = {} }) {
  const $ = (id) => doc.getElementById(id);
  const store = storage || (() => { try { return win.localStorage; } catch { return null; } })();
  const load = (k) => { try { return store?.getItem(k) ?? null; } catch { return null; } };
  const save = (k, v) => { try { v === null ? store?.removeItem(k) : store?.setItem(k, v); } catch { /* storage is optional */ } };
  const api = services.api || createApi({ fetch: fetch || win.fetch.bind(win) });
  const sleep = (ms) => new Promise((r) => win.setTimeout(r, ms));

  // ---------------------------------------------------------------- state
  let server = null;            // last /v1/state
  let clockOffset = 0;          // server time minus local time
  let deployment = null;        // verified on-chain deployment for the connected wallet
  let reads = null;
  let inventory = { skins: [0], royalActive: false };
  let balances = { imd: null, eth: null };
  let profile = null;
  let board = { epoch: null, rows: [] };
  let practiceRows = [];
  let weeks = [];
  let equipped = Number(load(KEYS.skin)) || 0;
  let trying = null;            // skin previewed in practice only
  let busy = false;             // one purchase / jackpot flow at a time
  let boardKind = 'week';
  let lastPractice = '';
  let closed = false;
  const el = Object.fromEntries(['wallet-btn', 'wallet-dialog', 'wallet-list', 'wallet-none', 'wallet-close', 'confirm-dialog', 'confirm-title', 'confirm-body',
    'confirm-ok', 'confirm-cancel', 'jp-amount', 'jp-countdown', 'jp-leader', 'jp-you', 'jp-note', 'play-free', 'play-paid', 'flow', 'board', 'board-empty', 'board-you',
    'board-week', 'board-practice', 'shop', 'royal-card', 'royal-buy', 'royal-state', 'profile', 'profile-empty', 'champions', 'champions-empty', 'practice-name',
    'practice-name-save', 'practice-name-note', 'contract-info', 'settle', 'net-warning', 'switch-chain', 'disconnect'].map((id) => [id, $(id)]));

  // ---------------------------------------------------------------- wallet
  const realRegistry = services.registry || createProviderRegistry({ target: win, onChange: () => { renderWalletList(); autoReconnect(); } });
  const devProvider = { request: ({ method, params }) => api.devRpc(method, params ?? []) };
  const registry = {
    list: () => [...realRegistry.list(), ...(server?.dev ? [{ uuid: DEV_WALLET_UUID, rdns: 'dev.local', label: 'Test wallet (local test chain)', ambiguous: false }] : [])],
    select: (uuid) => (uuid === DEV_WALLET_UUID && server?.dev ? { uuid, rdns: 'dev.local', label: 'Test wallet', provider: devProvider } : realRegistry.select(uuid)),
  };
  const wallet = createWalletSession({ registry, onState: () => onWalletChange() });
  const account = () => (wallet.state().status === 'connected' ? wallet.state().account : null);
  let walletGeneration = 0, triedReconnect = false;

  function renderWalletList() {
    const list = registry.list();
    el['wallet-none'].hidden = list.length > 0;
    el['wallet-list'].replaceChildren(...list.map((w) => {
      const b = doc.createElement('button');
      b.type = 'button'; b.className = 'btn wide'; b.textContent = w.ambiguous ? w.label + ' (conflict: disable the duplicate extension)' : w.label;
      b.disabled = w.ambiguous;
      b.addEventListener('click', () => connect(w.uuid, w.rdns));
      return b;
    }));
  }
  async function connect(uuid, rdns) {
    el['wallet-dialog'].close();
    try {
      await wallet.connect(uuid);
      save(KEYS.wallet, rdns);
    } catch (e) { flow(errorText(e), 'error'); }
  }
  /** Reconnect silently when this site is already authorized in the wallet used last time. Never prompts. */
  async function autoReconnect() {
    if (triedReconnect || wallet.state().status !== 'idle') return;
    const rdns = load(KEYS.wallet);
    const match = rdns && registry.list().find((w) => w.rdns === rdns && !w.ambiguous);
    if (!match) return;
    triedReconnect = true;
    try {
      const accounts = await registry.select(match.uuid).provider.request({ method: 'eth_accounts' });
      if (Array.isArray(accounts) && accounts.length) await wallet.connect(match.uuid);
    } catch { /* stay disconnected */ }
  }
  async function onWalletChange() {
    const gen = ++walletGeneration;
    const st = wallet.state();
    deployment = null; reads = null; profile = null;
    inventory = { skins: [0], royalActive: false }; balances = { imd: null, eth: null };
    el['net-warning'].hidden = st.status !== 'wrong-chain';
    renderAll();
    if (st.status !== 'connected' || !server?.paid) return;
    try {
      const reader = createReader(wallet.request);
      const config = await deploymentConfig(reader);
      const d = await verifyDeployment(reader, config);
      if (gen !== walletGeneration) return;
      if (d.arcade !== server.arcade.toLowerCase()) fail('CODE_MISMATCH');
      deployment = d; reads = contractReads(reader, d);
      await refreshWallet(gen);
    } catch (e) {
      console.error('[peperun] verify', e?.code, e);
      if (gen === walletGeneration) flow(errorText(e), 'error');
    }
    renderAll();
  }
  /** Published contract addresses. On a local test chain they come from the test server itself. */
  async function deploymentConfig(reader) {
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(win.location.hostname);
    if (server.dev && local) {
      const verifier = decodeWords(['address'], await reader.call(server.arcade, encodeCall('VERIFIER()')))[0];
      const token = decodeWords(['address'], await reader.call(server.arcade, encodeCall('IMD()')))[0];
      return { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: token }, roles: server.roles, deployed: { RunArcade: server.arcade, RunVerifier: verifier } };
    }
    const meta = doc.querySelector('meta[name="peperun-deployment"]')?.getAttribute('content');
    const res = await (fetch || win.fetch.bind(win))(meta, { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) fail('DEPLOYMENT_MISSING');
    return res.json();
  }
  async function refreshWallet(gen = walletGeneration) {
    const a = account();
    if (!a || !reads) return;
    const [imd, eth, inv, me] = await Promise.all([
      reads.balance(a), wallet.request('eth_getBalance', [a, 'latest']).then(quantity), reads.inventory(a, 'latest'),
      api.player(a).catch(() => null),
    ]);
    if (gen !== walletGeneration) return;
    balances = { imd, eth }; inventory = inv; profile = me;
    if (!inventory.skins.includes(equipped)) setEquipped(0);
    renderAll();
  }

  // ---------------------------------------------------------------- server data
  async function refreshServer() {
    try {
      const first = server === null;
      server = await api.state();
      clockOffset = (server.serverTime ?? Date.now()) - Date.now();
      if (first) { renderWalletList(); autoReconnect(); }
      if (server.paid) {
        const [b, h] = await Promise.all([api.leaderboard(), api.history()]);
        board = b; weeks = h.weeks;
        if (account() && !deployment && !busy) onWalletChange();
      }
      practiceRows = (await api.practiceBoard()).rows;
    } catch { if (server === null) server = { paid: false, offline: true }; }
    renderAll();
  }

  // ---------------------------------------------------------------- rendering
  const text = (tag, cls, content) => { const n = doc.createElement(tag); if (cls) n.className = cls; n.textContent = content; return n; };
  function flow(message, kind = 'info') {
    el.flow.textContent = message || '';
    el.flow.dataset.kind = kind;
  }
  function renderJackpot() {
    const paidOn = !!server?.paid;
    el['jp-amount'].textContent = paidOn ? formatImd(server.jackpot) + ' IMD' : '—';
    el['jp-leader'].textContent = paidOn && server.bestMeters > 0 ? server.bestMeters.toLocaleString('en-US') + ' m' : paidOn ? 'No score yet' : '—';
    el['jp-you'].textContent = profile ? (profile.weekBestMeters ? profile.weekBestMeters.toLocaleString('en-US') + ' m · #' + profile.weekRank : 'No run yet') : formatMeters(game.records.best) + ' (practice)';
    el['jp-note'].textContent = !server ? 'Loading…' : server.offline ? 'Game server offline: free practice only.'
      : !paidOn ? 'Jackpot play opens when the contract is live. Free practice is open now.'
        : server.dev ? 'Local test chain: test IMD only, nothing here is real money.' : server.purchasesPaused ? 'New purchases are paused.' : '';
    el.settle.hidden = !(paidOn && server.needsSettlement && account());
    renderCountdown();
  }
  function renderCountdown() {
    if (!server?.paid) { el['jp-countdown'].textContent = '—'; return; }
    const nowMs = Date.now() + clockOffset;
    el['jp-countdown'].textContent = formatCountdown(server.epochEndsAt - nowMs);
    const closedEntries = nowMs >= server.entryCutoffAt;
    el['play-paid'].textContent = closedEntries ? 'Entries closed until the reset' : 'Play for the jackpot · 1 IMD';
    el['play-paid'].disabled = busy || game.mode === 'paid' || closedEntries || server.purchasesPaused;
    el['play-free'].disabled = game.mode === 'paid';
  }
  function renderWalletButton() {
    const st = wallet.state();
    const b = el['wallet-btn'];
    if (st.status === 'connected') b.textContent = short(st.account) + (balances.imd !== null ? ' · ' + formatImd(balances.imd) + ' IMD' : '');
    else if (st.status === 'wrong-chain') b.textContent = 'Wrong network';
    else b.textContent = 'Connect wallet';
    b.dataset.state = st.status;
  }
  function renderBoard() {
    el['board-week'].setAttribute('aria-pressed', String(boardKind === 'week'));
    el['board-practice'].setAttribute('aria-pressed', String(boardKind === 'practice'));
    const me = account();
    let rows;
    if (boardKind === 'week') {
      rows = board.rows.map((r) => {
        const li = doc.createElement('li');
        if (r.wallet === me) li.className = 'me';
        li.append(text('span', 'rank', '#' + r.rank), text('span', 'who', short(r.wallet) + (r.wallet === me ? ' (you)' : '')));
        if (r.royal) li.append(text('span', 'badge royal', 'ROYAL · extra life'));
        if (r.skin) li.append(text('span', 'badge', SKIN_NAMES[r.skin] || ''));
        li.append(text('span', 'score', r.meters.toLocaleString('en-US') + ' m'));
        return li;
      });
      el['board-empty'].textContent = server?.paid ? 'No verified score this week yet. The first finished jackpot run takes the lead.' : 'The weekly ranking opens with jackpot play.';
      el['board-you'].textContent = profile ? (profile.weekRank ? 'You: #' + profile.weekRank + ' of ' + profile.weekPlayers + ' with ' + profile.weekBestMeters.toLocaleString('en-US') + ' m' : 'You have no verified score this week.') : '';
    } else {
      rows = practiceRows.map((r) => {
        const li = doc.createElement('li');
        li.append(text('span', 'rank', '#' + r.rank), text('span', 'who', r.name), text('span', 'score', r.meters.toLocaleString('en-US') + ' m'));
        return li;
      });
      el['board-empty'].textContent = 'No practice scores posted yet. Set a name in Profile and your best runs appear here.';
      el['board-you'].textContent = lastPractice;
    }
    el.board.replaceChildren(...rows);
    el['board-empty'].hidden = rows.length > 0;
  }
  function renderChampions() {
    const rows = weeks.map((w) => {
      const li = doc.createElement('li');
      const date = new Date(w.endedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      li.append(text('span', 'rank', date));
      if (w.rolledOver) li.append(text('span', 'who', 'No winner'), text('span', 'score', formatImd(w.amount) + ' IMD rolled over'));
      else {
        li.append(text('span', 'who', short(w.winner)));
        if (w.royal) li.append(text('span', 'badge royal', 'ROYAL'));
        li.append(text('span', 'badge', (w.meters ?? 0).toLocaleString('en-US') + ' m'), text('span', 'score', formatImd(w.amount) + ' IMD'));
      }
      if (w.tx && !server?.dev) { const a = text('a', 'tx', 'tx'); a.href = 'https://etherscan.io/tx/' + w.tx; a.target = '_blank'; a.rel = 'noopener noreferrer'; li.append(a); }
      return li;
    });
    el.champions.replaceChildren(...rows);
    el['champions-empty'].hidden = rows.length > 0;
  }

  // Animated skin previews, drawn from the same atlas the game uses.
  const previews = [];
  function skinCanvas(row) {
    const c = doc.createElement('canvas');
    c.width = 64; c.height = 64; c.className = 'skin-art';
    previews.push({ c, row });
    return c;
  }
  let previewFrame = 0;
  function drawPreviews() {
    const img = sprites?.characters;
    if (!img) return;
    previewFrame = (previewFrame + 1) % 4;
    for (const { c, row } of previews) {
      if (!c.isConnected) continue;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, 64, 64);
      ctx.drawImage(img, previewFrame * 64, row * 64, 64, 64, 0, 0, 64, 64);
    }
  }
  function renderShop() {
    previews.length = 0;
    const owned = new Set(inventory.skins);
    const connected = !!account() && !!deployment;
    el.shop.replaceChildren(...SKIN_NAMES.map((name, id) => {
      const card = doc.createElement('li');
      card.className = 'skin' + (id === equipped ? ' equipped' : '') + (owned.has(id) ? ' owned' : '');
      card.append(skinCanvas(id), text('strong', null, name));
      const action = doc.createElement('button');
      action.type = 'button'; action.className = 'btn small';
      if (owned.has(id)) {
        action.textContent = id === equipped ? 'Equipped' : 'Equip';
        action.disabled = id === equipped;
        action.addEventListener('click', () => { setEquipped(id); trying = null; game.setPracticeSkin(id); renderShop(); });
        card.append(text('span', 'tag', id === 0 ? 'Free' : 'Owned'), action);
      } else {
        action.textContent = 'Buy · 5 IMD';
        action.disabled = busy || !server?.paid;
        action.addEventListener('click', () => buySkin(id));
        const tryIt = doc.createElement('button');
        tryIt.type = 'button'; tryIt.className = 'btn small ghost';
        tryIt.textContent = trying === id ? 'Trying' : 'Try in practice';
        tryIt.addEventListener('click', () => { trying = id; game.setPracticeSkin(id); renderShop(); flow('Trying ' + name + ' in free practice. Jackpot runs use the skins you own.'); });
        card.append(text('span', 'tag', '5 IMD'), action, tryIt);
      }
      return card;
    }));
    // Royal
    const art = el['royal-card'].querySelector('.skin-art-slot');
    art.replaceChildren(skinCanvas(ROYAL_ROW));
    el['royal-state'].textContent = inventory.royalActive ? 'Active until the weekly reset. Every jackpot run you buy this week has one extra life.'
      : connected ? 'Not active this week.' : 'Connect a wallet to buy.';
    el['royal-buy'].textContent = inventory.royalActive ? 'Royal active this week' : 'Buy Royal Pepe · 10 IMD';
    el['royal-buy'].disabled = busy || inventory.royalActive || !server?.paid || (server && Date.now() + clockOffset >= server.entryCutoffAt);
    drawPreviews();
  }
  function renderProfile() {
    const a = account();
    el['profile-empty'].hidden = !!a;
    el.disconnect.hidden = !a && wallet.state().status !== 'wrong-chain';
    const rows = [];
    const row = (k, v) => { const d = doc.createElement('div'); d.append(text('dt', null, k), text('dd', null, v)); rows.push(d); };
    if (a) {
      row('Wallet', checksumAddress(a));
      row('IMD balance', balances.imd === null ? '…' : formatImd(balances.imd) + ' IMD');
      row('ETH balance', balances.eth === null ? '…' : (Number(balances.eth / 10n ** 14n) / 10000).toFixed(4) + ' ETH');
      row('Skins owned', (inventory.skins.length - 1) + ' of 20' + (inventory.skins.length > 1 ? ' (' + inventory.skins.filter(Boolean).map((i) => SKIN_NAMES[i]).join(', ') + ')' : ''));
      row('Royal Pepe', inventory.royalActive ? 'Active this week' : 'Not active');
      if (profile) {
        row('Jackpot runs', profile.games + ' bought · ' + profile.scoredGames + ' scored');
        row('Best verified run', profile.bestMeters ? profile.bestMeters.toLocaleString('en-US') + ' m' : '—');
        row('This week', profile.weekRank ? '#' + profile.weekRank + ' of ' + profile.weekPlayers + ' · ' + profile.weekBestMeters.toLocaleString('en-US') + ' m' : 'No verified score');
        row('Total spent', formatImd(profile.spent) + ' IMD');
        row('Jackpots won', profile.wins.length ? profile.wins.length + ' · ' + formatImd(profile.totalWon) + ' IMD' : 'None yet');
        for (const w of profile.wins) row('Won week ending ' + new Date((331200 + (w.epoch + 1) * 604800) * 1000).toLocaleDateString(), formatImd(w.amount) + ' IMD · ' + (w.meters ?? 0).toLocaleString('en-US') + ' m');
        const open = profile.openEntries.filter((e) => e.state === 'unplayed');
        if (open.length) row('Unplayed entries', open.length + ' paid and ready: press "Play for the jackpot" to use one');
      }
    }
    row('Practice best', formatMeters(game.records.best) + ' · ' + game.records.plays + ' runs on this device');
    el.profile.replaceChildren(...rows);
    if (doc.activeElement !== el['practice-name']) el['practice-name'].value = load(KEYS.name) || '';
  }
  function renderContract() {
    const parts = [];
    if (server?.paid) {
      parts.push('RunArcade contract: ' + server.arcade + (server.dev ? ' (local test chain)' : ''));
      parts.push('Paid in so far: ' + formatImd(server.totals.jackpot) + ' IMD to jackpots · ' + formatImd(server.totals.sunk) + ' IMD to the dead wallet · ' + formatImd(server.totals.developer) + ' IMD to the developer.');
    }
    parts.push('Dead wallet: ' + SINK + ' · Developer wallet: ' + DEV);
    el['contract-info'].textContent = parts.join('\n');
  }
  function renderAll() {
    if (closed) return;
    renderWalletButton(); renderJackpot(); renderBoard(); renderShop(); renderProfile(); renderChampions(); renderContract();
  }
  function setEquipped(id) { equipped = id; save(KEYS.skin, String(id)); if (trying === null) game.setPracticeSkin(id); }

  // ---------------------------------------------------------------- dialogs
  function confirm({ title, lines, ok }) {
    return new Promise((resolve) => {
      el['confirm-title'].textContent = title;
      el['confirm-body'].replaceChildren(...lines.map((l) => text('p', null, l)));
      el['confirm-ok'].textContent = ok;
      const done = (v) => { el['confirm-ok'].onclick = null; el['confirm-cancel'].onclick = null; el['confirm-dialog'].onclose = null; if (el['confirm-dialog'].open) el['confirm-dialog'].close(); resolve(v); };
      el['confirm-ok'].onclick = () => done(true);
      el['confirm-cancel'].onclick = () => done(false);
      el['confirm-dialog'].onclose = () => done(false);
      el['confirm-dialog'].showModal();
    });
  }
  const SPLIT_LINE = 'Every purchase is split by the contract in one transaction: 50% to this week\'s jackpot, 25% to the dead wallet (out of circulation; total supply does not change), 25% to the developer wallet.';

  // ---------------------------------------------------------------- purchases
  function requireWallet() {
    const st = wallet.state();
    if (st.status === 'wrong-chain') fail('WRONG_CHAIN');
    if (st.status !== 'connected') { renderWalletList(); el['wallet-dialog'].showModal(); fail('WALLET_NOT_CONNECTED'); }
    if (!deployment) fail(server?.paid ? 'DEPLOYMENT_MISSING' : 'PAID_PLAY_NOT_CONFIGURED');
    return st;
  }
  async function sendTx(from, data, label) {
    let hash;
    try { hash = await wallet.request('eth_sendTransaction', [{ from, to: label.to, data, value: '0x0' }]); }
    catch (e) { fail(e.code || walletErrorCode(e)); }
    if (!isHex(hash, 32)) fail('WALLET_ERROR');
    save(KEYS.pending, JSON.stringify({ hash, from, at: Date.now() }));
    flow(label.wait);
    const outcome = await waitForReceipt(wallet.request, { hash, from, sleep, pollMs: server?.dev ? 500 : 3000, deadlineMs: Date.now() + 20 * 60_000, now: () => Date.now() });
    save(KEYS.pending, null);
    if (outcome.status === 'reverted') fail('TX_REVERTED');
    if (outcome.status === 'replaced') fail('TX_REPLACED');
    if (outcome.status === 'dropped') fail('TX_DROPPED');
    return outcome.receipt;
  }
  /** Quote, exact approval when needed, purchase. Returns the parsed purchase log. Single flight. */
  async function purchase(action, sku, playKeyHash) {
    const st = requireWallet();
    const from = st.account, gen = st.generation, price = PRICE[action];
    const current = () => { const now = wallet.state(); if (now.status !== 'connected' || now.account !== from || now.generation !== gen) fail('ACCOUNT_CHANGED'); };
    if (await reads.balance(from) < price) fail('INSUFFICIENT_IMD');
    if (quantity(await wallet.request('eth_getBalance', [from, 'latest'])) === 0n) fail('INSUFFICIENT_ETH');
    flow('Preparing your purchase…');
    const quote = await api.quote({ wallet: from, action, sku, ...(playKeyHash ? { playKeyHash } : {}) });
    if (BigInt(quote.price) !== price || quote.arcade.toLowerCase() !== deployment.arcade || quote.admission.wallet.toLowerCase() !== from) fail('SERVER_ERROR');
    current();
    if (await reads.allowance(from) < price) {
      flow('Step 1 of 2: approve exactly ' + formatImd(price) + ' IMD in your wallet.');
      await sendTx(from, approveCalldata(deployment.arcade, price), { to: deployment.token.address, wait: 'Step 1 of 2: waiting for the approval to confirm…' });
      current();
    }
    flow('Confirm the purchase of ' + formatImd(price) + ' IMD in your wallet.');
    const receipt = await sendTx(from, purchaseCalldata(quote), { to: deployment.arcade, wait: 'Waiting for the purchase to confirm on Ethereum…' });
    const log = parsePurchaseLogs(receipt, { arcade: deployment.arcade, wallet: from, nonce: quote.admission.nonce });
    if (!log) fail('TX_REVERTED');
    game.cue('purchase');
    return log;
  }
  async function guarded(task) {
    if (busy) return flow(errorText('PURCHASE_IN_PROGRESS'), 'error');
    busy = true; renderAll();
    try { await task(); }
    catch (e) { console.error('[peperun]', e?.code, e); if (e.code !== 'WALLET_NOT_CONNECTED' && e.code !== 'CANCELLED') flow(errorText(e), 'error'); else if (e.code === 'CANCELLED') flow(''); }
    finally { busy = false; game.setMessage(null); await refreshWallet().catch(() => {}); await refreshServer(); }
  }
  const buySkin = (id) => guarded(async () => {
    requireWallet();
    if (!(await confirm({ title: 'Buy ' + SKIN_NAMES[id] + ' · 5 IMD', ok: 'Buy for 5 IMD', lines: [
      'A permanent cosmetic skin tied to your wallet. It is not an NFT and cannot be transferred or resold.',
      'Skins change looks only: same movement, same hitbox, no score advantage.', SPLIT_LINE] }))) fail('CANCELLED');
    await purchase(ACTION.SKIN, id);
    await refreshWallet();
    setEquipped(id); trying = null; game.setPracticeSkin(id);
    flow(SKIN_NAMES[id] + ' is yours and equipped.', 'ok');
  });
  const buyRoyal = () => guarded(async () => {
    requireWallet();
    if (!(await confirm({ title: 'Royal Pepe · 10 IMD', ok: 'Buy Royal for 10 IMD', lines: [
      'Royal Pepe gives exactly one extra life in every jackpot run you buy for the rest of this week. After your first crash you are revived and keep your distance; the second crash ends the run. Lives do not stack.',
      'This is a real gameplay advantage, and Royal runs are marked on the leaderboard. It expires at the weekly reset (Sunday 20:00 UTC) and must be bought again next week. It does not apply to entries you bought earlier.', SPLIT_LINE] }))) fail('CANCELLED');
    await purchase(ACTION.ROYAL, 21);
    game.cue('royal');
    flow('Royal Pepe is active until the weekly reset.', 'ok');
  });

  // ---------------------------------------------------------------- jackpot run
  /** A per-wallet, per-week secret that authorizes this browser to play the wallet's entries. Costs nothing. */
  async function playKey(from, epoch) {
    const cacheKey = 'peperun.playkey.' + from + '.' + epoch;
    let key = null;
    try { key = win.sessionStorage.getItem(cacheKey); } catch { /* not available */ }
    if (isHex(key, 32)) return key;
    flow('Sign the free message in your wallet to unlock your runs for this week.');
    const message = 'PEPE RUN play key\nWallet: ' + from + '\nWeek: ' + epoch + '\n\nSigning is free and only unlocks your own jackpot runs on this device.';
    let signature;
    try { signature = await wallet.request('personal_sign', [personalSignPayload(message), from]); } catch (e) { fail(e.code || walletErrorCode(e)); }
    if (!isHex(signature)) fail('WALLET_ERROR');
    key = keccak256(signature);
    try { win.sessionStorage.setItem(cacheKey, key); } catch { /* not available */ }
    return key;
  }
  const playPaid = () => guarded(async () => {
    if (game.mode === 'paid') return;
    if (!server?.paid) fail('PAID_PLAY_NOT_CONFIGURED');
    const st = requireWallet();
    const from = st.account;
    const key = await playKey(from, server.epoch);
    // An entry that is already paid for is played before anything new is bought.
    const me = await api.player(from);
    let entryId = me.openEntries.find((e) => e.state === 'unplayed')?.entryId ?? null;
    if (entryId) flow('You already have a paid entry (#' + entryId + '). Starting it now.');
    else {
      const skin = inventory.skins.includes(equipped) ? equipped : 0;
      if (!(await confirm({ title: 'Jackpot run · 1 IMD', ok: 'Pay 1 IMD and play', lines: [
        'One run for this week\'s jackpot. The highest verified distance when the week ends (Sunday 20:00 UTC) wins the whole jackpot, paid by the contract to the winner\'s wallet. Ties go to the earlier entry.',
        'The run starts right after the payment confirms and cannot be paused. Closing the tab or leaving for more than a few seconds forfeits the entry.',
        inventory.royalActive ? 'Royal Pepe is active: this run has one extra life.' : 'Players with Royal Pepe (10 IMD per week) get one extra life per run.', SPLIT_LINE] }))) fail('CANCELLED');
      game.setMessage({ title: 'JACKPOT RUN', body: 'Confirm in your wallet…', busy: true });
      entryId = (await purchase(ACTION.ENTRY, skin, keccak256(key))).entryId.toString();
    }
    game.setMessage({ title: 'GET READY', body: 'Entry #' + entryId + ' confirmed. Shuffling your course…', busy: true });
    let run;
    for (let i = 0; ; i++) {
      run = await api.runStart({ entryId, playKey: key });
      if (run.status !== 'waiting') break;
      if (i > 200) fail('SERVER_ERROR');
      flow('Waiting for ' + run.blocksLeft + ' more Ethereum block' + (run.blocksLeft === 1 ? '' : 's') + ' so nobody can predict your course…');
      await sleep(server.dev ? 1000 : 4000);
    }
    if (run.status === 'submitted') { flow('That entry was already played: ' + run.result.distanceMeters + ' m.'); return; }
    flow('Jackpot run in progress. No pauses.');
    renderCountdown();
    const result = await game.startPaid({ seed: run.seed, royal: run.royal, skinId: run.skin });
    game.setMessage({ title: formatMeters(result.distanceMm), body: 'Verifying your run…', busy: true });
    flow('Verifying your run…');
    let verdict;
    try { verdict = await submitWithRetry({ entryId, playKey: key, inputs: encodeInputs(result.masks) }); }
    catch (e) { game.endPaid(); throw e; }
    await showVerdict(verdict, from);
  });
  async function submitWithRetry(body) {
    for (let attempt = 0; ; attempt++) {
      try { return await api.runSubmit(body); }
      catch (e) { if (!(e instanceof ApiError) || (e.code !== 'SERVER_UNREACHABLE' && e.status < 500) || attempt >= 5) throw e; await sleep(1500 * (attempt + 1)); }
    }
  }
  function showVerdict(verdict, from) {
    return new Promise((resolve) => {
      const meters = verdict.distanceMeters.toLocaleString('en-US') + ' m';
      const finish = () => { game.setMessage(null); game.endPaid(); resolve(); };
      const base = { title: meters, primary: 'Continue', onPrimary: finish };
      if (verdict.txHash) {
        game.setMessage({ ...base, body: 'Verified and sent to the leaderboard. It appears as soon as Ethereum confirms it.' + (verdict.royalUsed ? ' Royal life used.' : '') });
        flow('Run verified: ' + meters + '.', 'ok');
      } else {
        // The relay is off or failed: the signed score can be recorded by the player.
        game.setMessage({ ...base, body: 'Verified. Record it on the leaderboard from your wallet (network fee only).', primary: 'Record my score',
          onPrimary: async () => {
            game.setMessage({ title: meters, body: 'Confirm in your wallet…', busy: true });
            try { await sendTx(from, verdict.calldata, { to: deployment.arcade, wait: 'Recording your score…' }); flow('Score recorded: ' + meters + '.', 'ok'); }
            catch (e) { flow(errorText(e) + ' Your signed score is kept: press "Play for the jackpot" to try recording it again before the week ends.', 'error'); }
            finish();
          }, secondary: 'Later', onSecondary: finish });
      }
    });
  }
  async function settleWeek() {
    await guarded(async () => {
      const st = requireWallet();
      await sendTx(st.account, encodeCall('settle()'), { to: deployment.arcade, wait: 'Settling the finished week…' });
      flow('Week settled. The jackpot was paid to the winner, or rolled over if nobody scored.', 'ok');
    });
  }

  // ---------------------------------------------------------------- practice ranking
  let practiceNoteText = '';
  async function onPracticeDeath({ seed, masks, distanceMm, newBest }) {
    practiceNoteText = '';
    renderProfile(); renderJackpot();
    const name = load(KEYS.name);
    if (!name || !newBest || distanceMm < 30000 || typeof seed !== 'number') return;
    try {
      const r = await api.practiceSubmit({ seed, inputs: encodeInputs(masks), name });
      lastPractice = 'Your last posted run: #' + r.rank + ' with ' + r.meters.toLocaleString('en-US') + ' m';
      practiceNoteText = r.rank ? ' Global practice rank #' + r.rank + '.' : '';
      practiceRows = (await api.practiceBoard()).rows;
      renderBoard();
    } catch { /* practice ranking is optional */ }
  }

  // ---------------------------------------------------------------- wiring
  el['wallet-btn'].addEventListener('click', () => {
    if (wallet.state().status === 'connected' || wallet.state().status === 'wrong-chain') return showTab('profile');
    realRegistry.refresh?.(); renderWalletList(); el['wallet-dialog'].showModal();
  });
  el['wallet-close'].addEventListener('click', () => el['wallet-dialog'].close());
  el['switch-chain'].addEventListener('click', async () => { try { await wallet.switchToMainnet(); } catch (e) { flow(errorText(e), 'error'); } });
  el.disconnect.addEventListener('click', () => { save(KEYS.wallet, null); wallet.disconnect(); flow('Wallet disconnected.'); });
  el['play-paid'].addEventListener('click', playPaid);
  el['play-free'].addEventListener('click', () => { if (game.mode === 'practice') { game.setMessage(null); $('primary').click(); } });
  el['royal-buy'].addEventListener('click', buyRoyal);
  el.settle.addEventListener('click', settleWeek);
  el['board-week'].addEventListener('click', () => { boardKind = 'week'; renderBoard(); });
  el['board-practice'].addEventListener('click', () => { boardKind = 'practice'; renderBoard(); });
  el['practice-name-save'].addEventListener('click', () => {
    const v = el['practice-name'].value.trim();
    if (v && !/^[A-Za-z0-9 _.-]{2,16}$/.test(v)) { el['practice-name-note'].textContent = errorText('INVALID_NAME'); return; }
    save(KEYS.name, v || null);
    el['practice-name-note'].textContent = v ? 'Saved. Your new personal bests are posted as "' + v + '".' : 'Cleared. Practice runs stay on this device.';
  });
  const tabs = [...doc.querySelectorAll('[data-tab]')];
  function showTab(name) {
    for (const t of tabs) { const on = t.dataset.tab === name; t.setAttribute('aria-selected', String(on)); $('tab-' + t.dataset.tab).hidden = !on; }
    if (name === 'shop') drawPreviews();
  }
  for (const t of tabs) t.addEventListener('click', () => showTab(t.dataset.tab));
  showTab('ranking');

  const timers = [win.setInterval(renderCountdown, 1000), win.setInterval(drawPreviews, 140), win.setInterval(() => { if (!doc.hidden) refreshServer(); }, 10_000),
    win.setInterval(() => { if (!doc.hidden && !busy) refreshWallet().catch(() => {}); }, 30_000)];
  game.setPracticeSkin(equipped);
  renderAll();
  refreshServer();

  return Object.freeze({
    playPaid, onPracticeDeath,
    practiceNote: () => practiceNoteText,
    paidLabel: () => (server?.paid ? 'Play for the jackpot · 1 IMD' : null),
    close() { closed = true; timers.forEach((t) => win.clearInterval(t)); realRegistry.close?.(); },
  });
}
