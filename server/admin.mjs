// Password-protected setup page for the operator: shows the server's signer addresses and the launch brief,
// checks a deployed contract against this build, and switches jackpot play on.
//
// Security model:
//  - the login is a salted scrypt hash in secrets/admin.json; failed logins are rate limited per address and globally;
//  - a session is a random 256-bit token in an HttpOnly, SameSite=Strict cookie, valid for two hours;
//  - every state-changing request needs that cookie, a custom header and a same-origin Origin (no CSRF);
//  - no private key is ever sent to the browser, and the page cannot change keys;
//  - "go live" only accepts a contract whose on-chain code is this build and whose signer roles are this
//    server's keys, and once live the contract address is locked (changing it means editing a file on the server).
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { encodeWord, keccakText, isHex } from '../backend/protocol/hashing.mjs';
import { createReader, verifyDeployment, MAINNET_IMD, DEV } from '../web/js/chain/contract.mjs';
import { ROOT } from '../tools/common.mjs';
import { httpRpc } from './chain.mjs';
import { checkAdmin } from './secrets.mjs';

const SESSION_MS = 2 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_CLIENT = 5, MAX_FAILS_GLOBAL = 40;
const COOKIE = 'peperun_admin';
const FILES = Object.freeze({
  '/setup': ['setup.html', 'text/html; charset=utf-8'], '/setup/': ['setup.html', 'text/html; charset=utf-8'],
  '/setup/setup.css': ['setup.css', 'text/css; charset=utf-8'], '/setup/setup.js': ['setup.js', 'text/javascript; charset=utf-8'],
});
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export class AdminError extends Error { constructor(code, status = 400) { super(code); this.code = code; this.status = status; } }
const sha = (s) => createHash('sha256').update(s).digest('hex');

function repository() {
  let url = null, commit = process.env.PEPERUN_COMMIT || null;
  try { url = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).repository?.url ?? null; } catch { /* optional */ }
  if (!commit) { try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a git checkout */ } }
  return { url, commit };
}

/** The text the owner pastes into the launch job: exactly what to deploy and how. */
export function launchBrief({ url, commit }, owner = DEV) {
  return [
    `Deploy two existing contracts on Ethereum mainnet (chainId 1) from the public repository ${url ?? '[REPOSITORY URL]'} exactly as they stand at commit ${commit ?? '[COMMIT]'}. Do not modify any source file.`,
    '1. src/RunVerifier.sol (contract RunVerifier, no constructor arguments).',
    `2. src/RunArcade.sol (contract RunArcade) with constructor arguments, in order: the RunVerifier address from step 1, owner ${owner}, token ${MAINNET_IMD}.`,
    'Compile with the repository\'s foundry.toml unchanged: solc 0.8.26, optimizer enabled with 200 runs, EVM version cancun, bytecode_hash none, cbor_metadata false, viaIR off.',
    'Do not call configureRoles and do not deploy anything else (no token, no site).',
    'Verify both contracts on Etherscan. Return the RunVerifier address, the RunArcade address and the RunArcade deployment block number.',
  ].join('\n');
}

const word = (data, i) => data.slice(2 + i * 64, 66 + i * 64);

/**
 * Full check of a deployed RunArcade against this build and this server's keys.
 * Returns { ok, steps: [{ id, ok, text }], arcade, verifier, owner, deploymentBlock, configureRoles }.
 */
export async function inspect({ rpc, arcade, keys, deploymentBlock = null, expectChainId = 1 }) {
  const steps = [];
  const step = (id, ok, text) => { steps.push({ id, ok, text }); return ok; };
  const out = { ok: false, steps, arcade: null, verifier: null, owner: null, deploymentBlock: null, rolesConfigured: false, configureRoles: null };
  if (!isHex(arcade, 20)) { step('address', false, 'That is not a contract address (0x followed by 40 hex characters).'); return out; }
  arcade = arcade.toLowerCase(); out.arcade = arcade;
  let chainId;
  try { chainId = Number(BigInt(await rpc('eth_chainId', []))); } catch { step('rpc', false, 'The RPC endpoint did not answer. Check the URL.'); return out; }
  if (!step('rpc', chainId === expectChainId, chainId === expectChainId ? 'RPC endpoint answers for Ethereum mainnet.' : `The RPC endpoint is chain ${chainId}, not Ethereum mainnet.`)) return out;

  const reader = createReader((method, params) => rpc(method, params ?? []));
  let verifier;
  try { verifier = '0x' + word(await reader.call(arcade, keccakText('VERIFIER()').slice(0, 10)), 0).slice(24); }
  catch { step('code', false, 'No RunArcade contract answers at this address.'); return out; }
  out.verifier = verifier;
  let d;
  try {
    d = await verifyDeployment(reader, { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: MAINNET_IMD }, roles: null, deployed: { RunArcade: arcade, RunVerifier: verifier } });
  } catch (e) {
    const why = { CODE_MISMATCH: 'The contract code on-chain is not this build (wrong compiler settings or modified source). It cannot be used; it must be deployed again from the pinned commit.',
      CODE_MISSING: 'There is no contract code at this address.', TOKEN_MISMATCH: 'The contract was deployed with the wrong token address.',
      RULES_MISMATCH: 'The contract carries different game rules than this server.', WRONG_CHAIN: 'Wrong chain.' }[e?.code] ?? `Verification failed (${e?.code ?? 'unknown'}).`;
    step('code', false, why); return out;
  }
  step('code', true, 'Both contracts match this build byte for byte: RunArcade and RunVerifier, IMD token, prices 1 / 5 / 10 IMD, dead wallet and developer wallet.');
  out.owner = d.owner;
  step('owner', true, `Contract owner: ${d.owner}. The owner can pause new purchases and nothing else.`);

  const mine = { admissionAuthority: keys.admission.address, scoreAuthority: keys.score.address, replayVerifier: keys.replay.address };
  const args = [mine.admissionAuthority, mine.scoreAuthority, mine.replayVerifier];
  out.configureRoles = { to: arcade, from: d.owner, admissionAuthority: args[0], scoreAuthority: args[1], replayVerifier: args[2],
    calldata: keccakText('configureRoles(address,address,address)').slice(0, 10) + args.map((a) => encodeWord('address', a)).join('') };
  out.rolesConfigured = d.purchase.rolesConfigured === true;
  if (!out.rolesConfigured) step('roles', false, 'The signer roles are not set yet. The owner wallet must call configureRoles once with the three addresses below.');
  else {
    const same = d.roles && Object.keys(mine).every((k) => d.roles[k] === mine[k]);
    step('roles', !!same, same ? 'The signer roles on-chain are this server\'s keys.'
      : 'The signer roles on-chain are NOT this server\'s keys. They can never be changed, so this contract cannot be used with this server.');
  }
  step('paused', d.purchase.purchasesPaused === false, d.purchase.purchasesPaused === false ? 'Purchases are not paused.' : 'Purchases are paused by the owner. The owner must call setPurchasesPaused(false).');

  if (keys.relay) {
    const wei = BigInt(await rpc('eth_getBalance', [keys.relay.address, 'latest']));
    const eth = Number(wei / 10n ** 12n) / 1e6;
    step('relay', wei > 2n * 10n ** 15n, wei > 2n * 10n ** 15n ? `Relay wallet holds ${eth} ETH for score and settlement fees.`
      : `Relay wallet ${keys.relay.address} holds ${eth} ETH. Send it some ETH (0.05 is a good start) so scores and weekly payouts can be recorded.`);
  } else step('relay', true, 'No relay key: players will record their own scores and anyone can settle a week.');

  out.deploymentBlock = Number.isSafeInteger(deploymentBlock) && deploymentBlock > 0 ? deploymentBlock : await findDeploymentBlock(rpc, arcade);
  step('block', out.deploymentBlock !== null, out.deploymentBlock !== null ? `Deployment block ${out.deploymentBlock}.` : 'Could not find the deployment block automatically. Enter the RunArcade deployment block number.');
  out.ok = steps.every((s) => s.ok);
  return out;
}

/** First block at which the address has code (binary search; needs an RPC that serves old state). */
async function findDeploymentBlock(rpc, address) {
  try {
    let hi = Number(BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).number)), lo = 0;
    const has = async (n) => (await rpc('eth_getCode', [address, '0x' + n.toString(16)])) !== '0x';
    if (!(await has(hi))) return null;
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (await has(mid)) hi = mid; else lo = mid + 1; }
    return lo;
  } catch { return null; }
}

/**
 * @param o.admin     login record from loadAdmin(), or null (setup page disabled)
 * @param o.keys      server key objects
 * @param o.runtime   { live(), config(), goLive({ rpcUrl, arcade, deploymentBlock }) }
 */
export function createAdmin({ admin, keys, runtime, now = () => Date.now(), makeRpc = (url) => httpRpc(url), keysInfo = {}, allowHttpRpc = false }) {
  const sessions = new Map();           // sha256(token) -> expiry
  const fails = new Map();              // client -> [timestamps]
  let globalFails = [];
  const repo = repository();

  const recent = (list) => list.filter((t) => now() - t < WINDOW_MS);
  function throttle(client) {
    globalFails = recent(globalFails);
    const mine = recent(fails.get(client) ?? []);
    fails.set(client, mine);
    if (mine.length >= MAX_FAILS_PER_CLIENT || globalFails.length >= MAX_FAILS_GLOBAL) throw new AdminError('TOO_MANY_ATTEMPTS', 429);
  }
  function session(req) {
    const m = /(?:^|;\s*)peperun_admin=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '');
    if (!m) return false;
    const exp = sessions.get(sha(m[1]));
    if (!exp || exp < now()) { sessions.delete(sha(m[1])); return false; }
    return m[1];
  }
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (req.headers['x-peperun-admin'] !== '1') return false;
    if (!origin) return true; // non-browser client: the custom header already rules out a cross-site form
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }
  const secureCookie = (req) => !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host ?? '');
  const cookie = (req, value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookie(req) ? '; Secure' : ''}`;

  function rpcFor(url) {
    let u; try { u = new URL(url); } catch { throw new AdminError('INVALID_RPC_URL'); }
    const local = /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (local || allowHttpRpc))) throw new AdminError('INVALID_RPC_URL');
    return makeRpc(u.href);
  }
  function status() {
    const cfg = runtime.config();
    return {
      live: runtime.live(), locked: runtime.live(),
      signers: { admissionAuthority: keys.admission.address, scoreAuthority: keys.score.address, replayVerifier: keys.replay.address },
      relay: keys.relay?.address ?? null,
      keysSource: keysInfo.source === 'environment' ? 'environment variables' : 'secrets/keys.json on the server', keysCreatedThisStart: !!keysInfo.created,
      repository: repo, brief: launchBrief(repo),
      config: cfg ? { arcade: cfg.arcade, deploymentBlock: cfg.deploymentBlock, rpcHost: (() => { try { return new URL(cfg.rpcUrl).host; } catch { return null; } })() } : null,
    };
  }

  /** Returns true when the request was an admin route and has been answered. */
  async function handle(req, res, url, client, readBody) {
    const path = url.pathname;
    const json = (statusCode, body, headers = {}) => {
      res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(JSON.stringify(body));
    };
    if (FILES[path]) {
      if (!admin) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Setup is not enabled on this server.\n'); return true; }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return true; }
      const [file, type] = FILES[path];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer', 'content-security-policy': PAGE_CSP, 'x-robots-tag': 'noindex' });
      res.end(req.method === 'HEAD' ? undefined : readFileSync(new URL('./setup/' + file, import.meta.url)));
      return true;
    }
    if (!path.startsWith('/admin/')) return false;
    try {
      if (!admin) throw new AdminError('NOT_FOUND', 404);
      if (req.method !== 'POST') throw new AdminError('METHOD_NOT_ALLOWED', 405);
      if (!sameOrigin(req)) throw new AdminError('FORBIDDEN', 403);
      if (path === '/admin/login') {
        throttle(client);
        const body = await readBody(req, 4096);
        if (!checkAdmin(admin, body?.name, body?.password)) {
          fails.get(client).push(now()); globalFails.push(now());
          throw new AdminError('WRONG_LOGIN', 401);
        }
        const token = randomBytes(32).toString('hex');
        for (const [k, exp] of sessions) if (exp < now()) sessions.delete(k);
        sessions.set(sha(token), now() + SESSION_MS);
        return json(200, { ok: true }, { 'set-cookie': cookie(req, token, SESSION_MS / 1000) }), true;
      }
      const token = session(req);
      if (!token) throw new AdminError('NOT_SIGNED_IN', 401);
      if (path === '/admin/logout') { sessions.delete(sha(token)); return json(200, { ok: true }, { 'set-cookie': cookie(req, 'x', 0) }), true; }
      if (path === '/admin/status') return json(200, status()), true;
      if (path === '/admin/check' || path === '/admin/golive') {
        if (runtime.live()) throw new AdminError('ALREADY_LIVE', 409);
        const body = await readBody(req, 4096);
        const block = body?.deploymentBlock === undefined || body.deploymentBlock === '' ? null : Number(body.deploymentBlock);
        const report = await inspect({ rpc: rpcFor(body?.rpcUrl), arcade: body?.arcade, keys, deploymentBlock: block, expectChainId: runtime.chainId ?? 1 });
        if (path === '/admin/golive') {
          if (!report.ok) return json(409, { error: { code: 'NOT_READY' }, report }), true;
          await runtime.goLive({ rpcUrl: new URL(body.rpcUrl).href, arcade: report.arcade, deploymentBlock: report.deploymentBlock });
          return json(200, { live: true, report }), true;
        }
        return json(200, { report }), true;
      }
      throw new AdminError('NOT_FOUND', 404);
    } catch (error) {
      if (error instanceof AdminError || error?.status) return json(error.status ?? 400, { error: { code: error.code } }), true;
      return json(502, { error: { code: 'CHECK_FAILED' } }), true;
    }
  }
  return Object.freeze({ handle, enabled: !!admin });
}

// CLI: node server/admin.mjs set-login   (reads PEPERUN_ADMIN_NAME and PEPERUN_ADMIN_PASSWORD from the environment)
if (process.argv[1] && /[\\/]admin\.mjs$/.test(process.argv[1]) && process.argv[2] === 'set-login') {
  const { saveAdmin } = await import('./secrets.mjs');
  const { join } = await import('node:path');
  try {
    saveAdmin(join(ROOT, 'secrets', 'admin.json'), { name: process.env.PEPERUN_ADMIN_NAME, password: process.env.PEPERUN_ADMIN_PASSWORD });
    console.log('Setup login saved to secrets/admin.json (hash only). Restart the server, then open /setup.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
