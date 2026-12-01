// Operator setup page. All state lives on the server; this script only renders it.
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };

async function call(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-peperun-admin': '1' }, body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (res.status === 401 && path !== '/admin/login') { showLogin(); throw Object.assign(new Error('NOT_SIGNED_IN'), { code: 'NOT_SIGNED_IN' }); }
  if (!res.ok && !(data && data.report)) throw Object.assign(new Error(data?.error?.code || 'ERROR'), { code: data?.error?.code || 'ERROR', status: res.status });
  return data;
}
const MESSAGES = {
  WRONG_LOGIN: 'Wrong name or password.',
  TOO_MANY_ATTEMPTS: 'Too many failed attempts. Wait 15 minutes and try again.',
  RATE_LIMITED: 'Too many requests. Wait a minute.',
  INVALID_RPC_URL: 'The RPC URL must start with https://',
  ALREADY_LIVE: 'Jackpot play is already live.',
  CHECK_FAILED: 'The check could not be completed. The RPC endpoint may be down or the URL wrong.',
  NOT_READY: 'Not every check passed.',
};
const say = (e) => MESSAGES[e?.code] || 'Something went wrong (' + String(e?.code || 'unknown').replace(/[^A-Z_]/g, '') + ').';

function copyButton(text) {
  const b = el('button', 'Copy', 'ghost');
  b.type = 'button';
  b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); } catch { b.textContent = 'Select and copy'; } });
  return b;
}
function kv(target, rows) {
  target.replaceChildren(...rows.map(([k, v, copy]) => {
    const d = el('div'); const dd = el('dd'); dd.append(el('span', v)); if (copy) dd.append(copyButton(v));
    d.append(el('dt', k), dd); return d;
  }));
}

function showLogin() { $('login').hidden = false; $('app').hidden = true; $('logout').hidden = true; }
let lastReport = null;

async function refresh() {
  const s = await call('/admin/status');
  $('login').hidden = true; $('app').hidden = false; $('logout').hidden = false;
  kv($('keys'), [
    ['Admission signer', s.signers.admissionAuthority, true], ['Score signer', s.signers.scoreAuthority, true],
    ['Replay signer', s.signers.replayVerifier, true], ['Relay wallet (send it ETH for fees)', s.relay ?? 'not configured', !!s.relay],
  ]);
  $('keys-source').textContent = s.keysSource;
  $('brief').value = s.brief;
  $('repo').textContent = s.repository.commit ? 'Pinned commit ' + s.repository.commit.slice(0, 12) : 'Commit unknown: fill in [COMMIT] by hand.';
  $('live-card').hidden = !s.live;
  for (const id of ['connect-card', 'golive-card']) $(id).hidden = s.live;
  if (s.live && s.config) kv($('live-info'), [['RunArcade', s.config.arcade, true], ['Deployment block', String(s.config.deploymentBlock)], ['RPC host', s.config.rpcHost ?? 'local']]);
}

function renderReport(report) {
  lastReport = report;
  $('report').replaceChildren(...report.steps.map((st) => el('li', st.text, st.ok ? 'ok' : 'bad')));
  const needRoles = report.configureRoles && !report.rolesConfigured && report.steps.some((s) => s.id === 'roles');
  $('roles-box').hidden = !needRoles;
  if (needRoles) {
    const url = 'https://etherscan.io/address/' + report.arcade + '#writeContract';
    $('etherscan').textContent = url; $('etherscan').href = url;
    $('owner').textContent = report.owner;
    kv($('role-args'), [['1. admissionAuthority', report.configureRoles.admissionAuthority, true], ['2. scoreAuthority', report.configureRoles.scoreAuthority, true], ['3. replayVerifier', report.configureRoles.replayVerifier, true]]);
  }
  $('golive').disabled = !report.ok;
  if (report.deploymentBlock && !$('block').value) $('block').value = String(report.deploymentBlock);
  $('check-note').textContent = report.ok ? 'Everything checks out. You can go live.' : 'Not ready yet: fix the items marked ✗, then press Check again.';
}
const form = () => ({ rpcUrl: $('rpc').value.trim(), arcade: $('arcade').value.trim(), deploymentBlock: $('block').value.trim() });

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-note').textContent = '';
  try {
    await call('/admin/login', { name: $('name').value, password: $('password').value });
    $('password').value = '';
    await refresh();
  } catch (err) { $('login-note').textContent = say(err); }
});
$('logout').addEventListener('click', async () => { try { await call('/admin/logout'); } catch { /* already signed out */ } showLogin(); });
$('copy-brief').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('brief').value); $('copy-brief').textContent = 'Copied'; } catch { $('brief').select(); } });
$('check-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('check-btn').disabled = true; $('golive').disabled = true;
  $('check-note').textContent = 'Checking the contract on Ethereum…';
  try { renderReport((await call('/admin/check', form())).report); }
  catch (err) { $('check-note').textContent = say(err); $('report').replaceChildren(); $('roles-box').hidden = true; }
  finally { $('check-btn').disabled = false; }
});
for (const id of ['rpc', 'arcade', 'block']) $(id).addEventListener('input', () => { $('golive').disabled = true; });
$('golive').addEventListener('click', async () => {
  if (!lastReport?.ok) return;
  $('golive').disabled = true;
  $('golive-note').textContent = 'Switching on…';
  try {
    const r = await call('/admin/golive', form());
    if (r.live) { $('golive-note').textContent = 'Jackpot play is live.'; await refresh(); }
    else { renderReport(r.report); $('golive-note').textContent = say({ code: 'NOT_READY' }); }
  } catch (err) { $('golive-note').textContent = say(err); }
});

refresh().catch(() => showLogin());
