// Client for the PEPE RUN arcade server (server/http.mjs). Same origin by default.
export class ApiError extends Error {
  constructor(code, status) { super(code); this.name = 'ApiError'; this.code = code; this.status = status; }
}

export function createApi({ base = '', fetch = globalThis.fetch.bind(globalThis) } = {}) {
  async function call(method, path, body) {
    let res;
    try {
      res = await fetch(base + path, {
        method, credentials: 'omit', cache: 'no-store',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new ApiError('SERVER_UNREACHABLE', 0); }
    let data = null;
    try { data = await res.json(); } catch { /* handled below */ }
    if (!res.ok || !data) throw new ApiError(data?.error?.code || 'SERVER_ERROR', res.status);
    return data;
  }
  return Object.freeze({
    state: () => call('GET', '/v1/state'),
    deployment: () => call('GET', '/v1/deployment'),
    leaderboard: (epoch) => call('GET', '/v1/leaderboard' + (epoch === undefined ? '' : '?epoch=' + epoch)),
    history: () => call('GET', '/v1/history'),
    player: (wallet) => call('GET', '/v1/player?wallet=' + wallet),
    practiceBoard: () => call('GET', '/v1/practice'),
    practiceSubmit: (run) => call('POST', '/v1/practice', run),
    quote: (request) => call('POST', '/v1/quote', request),
    runStart: (request) => call('POST', '/v1/run/start', request),
    runSubmit: (request) => call('POST', '/v1/run/submit', request),
    devRpc: async (method, params) => (await call('POST', '/dev/rpc', { method, params })).result,
  });
}

/** Plain-language text for every error a player can meet. Unknown codes fall back to a generic line. */
const MESSAGES = Object.freeze({
  SERVER_UNREACHABLE: 'The game server is not reachable. Check your connection and try again.',
  SERVER_ERROR: 'The game server had a problem. Try again in a moment.',
  UPSTREAM_UNAVAILABLE: 'Ethereum is not reachable from the game server right now. Try again in a moment.',
  RATE_LIMITED: 'Too many requests. Wait a minute and try again.',
  PAID_PLAY_NOT_CONFIGURED: 'Jackpot play is not open yet. Free practice is available.',
  ENTRIES_CLOSED: 'Entries for this week are closed. They close 30 minutes before the weekly reset.',
  PURCHASES_PAUSED: 'New purchases are paused. Skins you own, scores and payouts are not affected.',
  WEEK_CLOSED: 'This week has already closed.',
  ALREADY_SCORED: 'This entry already has a score.',
  UNKNOWN_ENTRY: 'The game server does not know this entry.',
  NOT_YOUR_RUN: 'This entry belongs to a different wallet session.',
  RUN_NOT_STARTED: 'This run was never started.',
  RUN_NOT_FINISHED: 'The run was not finished.',
  RUN_TOO_SLOW: 'The run was interrupted for too long, so it cannot be verified. Paid runs cannot be paused.',
  RUN_TOO_FAST: 'The run could not be verified.',
  INVALID_REPLAY: 'The run data could not be verified.',
  INVALID_NAME: 'Use 2 to 16 letters, numbers, spaces, dots, dashes or underscores.',
  USER_REJECTED: 'Cancelled in the wallet.',
  WALLET_REQUEST_PENDING: 'Your wallet already has a request open. Open the wallet and finish or cancel it.',
  WALLET_NOT_CONNECTED: 'Connect a wallet first.',
  WALLET_DISCONNECTED: 'The wallet disconnected.',
  WALLET_AMBIGUOUS: 'Two extensions claim to be the same wallet. Disable one of them and reload.',
  WALLET_ERROR: 'The wallet reported an error.',
  WRONG_CHAIN: 'Switch your wallet to Ethereum mainnet.',
  ACCOUNT_CHANGED: 'The wallet account or network changed, so this was cancelled. Nothing was charged for the cancelled step.',
  INSUFFICIENT_IMD: 'Not enough IMD in this wallet.',
  INSUFFICIENT_ETH: 'Not enough ETH in this wallet to pay the network fee.',
  TX_REVERTED: 'The transaction failed on-chain. No IMD was taken.',
  TX_REPLACED: 'The transaction was replaced or cancelled in the wallet.',
  TX_DROPPED: 'The transaction was not confirmed in time. Check your wallet before trying again.',
  DEPLOYMENT_MISSING: 'The game contracts are not published yet.',
  CODE_MISMATCH: 'The contract on-chain is not the published PEPE RUN build. Purchases are blocked.',
  CODE_MISSING: 'There is no contract at the published address. Purchases are blocked.',
  ROLES_NOT_CONFIGURED: 'The contract is deployed but not opened for purchases yet.',
  SKIN_NOT_OWNED: 'You do not own that skin.',
  ALREADY_OWNED: 'You already own this.',
  ROYAL_ACTIVE: 'Royal Pepe is already active for this week.',
  PURCHASE_IN_PROGRESS: 'A purchase is already in progress.',
  RELAY_FAILED: 'Your score is verified and signed, but sending it on-chain failed. Use "Record my score" to send it yourself.',
});
export const errorText = (error) => {
  const code = typeof error === 'string' ? error : error?.code;
  return MESSAGES[code] || 'Something went wrong (' + String(code || 'unknown').replace(/[^A-Z0-9_]/gi, '').slice(0, 40) + ').';
};
