# PEPE RUN: run it, test it, launch it

Everything runs from one Node process (Node 22.13 or newer, no dependencies to install).

## 1. Play it locally (test chain, no real money)

```sh
npm run dev
```

Open http://127.0.0.1:8080/. This starts the real contracts in an in-memory test chain with a stand-in
IMD token and a "Test wallet" holding 500 test IMD. Connect it from "Connect wallet" and you can buy
jackpot runs, skins and Royal Pepe, play, and see the leaderboard update. The chain is new on every start.

## 2. Launch free practice only

```sh
npm run site      # builds dist/
npm start         # serves dist/ and the practice leaderboard on PORT (default 8080)
```

With no contract configured the site offers free practice and the practice leaderboard. Put it behind
HTTPS (any reverse proxy or host that runs Node). The server keeps its state in `data/arcade.json`.

## 3. Open jackpot play on Ethereum mainnet

These steps spend real ETH and are permanent. The plain-language checklist of who does what is in
[SETUP.md](SETUP.md).

### Route A: contracts launched by someone else (for example an IMD launch)

1. Start the server (`npm start`). It creates `secrets/keys.json` on first start. Back it up offline.
2. Enable the setup page once, then restart:
   ```sh
   PEPERUN_ADMIN_NAME=<name> PEPERUN_ADMIN_PASSWORD=<at least 10 characters> npm run set-login
   ```
3. Open `/setup`, sign in, copy the launch brief and have the contracts deployed from it.
4. Paste the RPC URL and the RunArcade address into the setup page and press Check. It verifies the
   on-chain code against this build and tells the owner exactly how to call `configureRoles`.
5. When every check is green, press "Switch jackpot play on". The address is then locked.

The setup page stores only a salted hash of the password, limits failed logins, uses a two-hour
HttpOnly session cookie, never sends a private key to the browser, and only accepts a contract whose
code is this build and whose signer roles are this server's keys. Serve it over HTTPS only.

### Route B: deploy from this repository yourself

```sh
npm run keygen                      # writes secrets/peperun.env, prints the four addresses
# load that file, then set PEPERUN_RPC_URL, PEPERUN_DEPLOYER_KEY and PEPERUN_CONFIRM=mainnet
node server/deploy.mjs plan         # prints the steps, sends nothing
node server/deploy.mjs broadcast    # deploys RunVerifier and RunArcade, sets the roles
```

Start the server with `PEPERUN_ARCADE`, `PEPERUN_DEPLOYMENT_BLOCK`, `PEPERUN_RPC_URL` and the four keys
in its environment. The deployer becomes the contract owner.

### After either route

- Verify the source on Etherscan with `deployments/compiled/standard-json-input.json`
  (solc 0.8.26, optimizer 200 runs, EVM cancun, no metadata hash).
- Do one real run yourself before announcing: buy an entry, play, check the score transaction and the
  leaderboard. Then let a full week close and check the settlement and payout.

## What the pieces are

| Path | What it does |
| --- | --- |
| `src/RunArcade.sol`, `src/RunVerifier.sol` | Prices (1 / 5 / 10 IMD), the 50 / 25 / 25 split, skins, Royal, weekly jackpot, settlement |
| `game/engine.mjs` | The deterministic game. The browser plays it; the server replays it to verify |
| `server/` | Game server: purchase admissions, course seeds, replay verification, score signing and relay, weekly settlement, leaderboards, and the operator setup page (`/setup`) |
| `web/` | The site: game, wallet (MetaMask and Rabby via EIP-6963), shop, leaderboards, profile |
| `server/test/` | End-to-end tests against the real compiled contracts: `npm run test:server` |

## How a jackpot run is kept honest

1. The server commits to a secret seed inside the signed purchase admission, before the player pays.
2. After the payment is mined, the course seed is derived from that secret and a later block hash, so
   neither side can choose the course. The seed is revealed once and a real-time clock starts.
3. The player plays locally at full frame rate. Every input is recorded per 1/60 s tick.
4. The server replays the inputs with the same engine. It signs only a finished run that fits in real
   time since the reveal. Both score signatures are needed by the contract.
5. Anyone can call `settle()` after Sunday 20:00 UTC. The contract pays the best score, or rolls over.

## Known limits (tell players, plan for them)

- **Score trust.** Scores are attested by two keys held by whoever runs the server. Those keys together
  could sign a score that was never played, or refuse to sign a real one. The contract stops everything
  else (no withdrawal, no hand-picked payout, fixed prices and split), but not that. Keep the keys safe.
- **Bots.** A program can play the game as well as or better than a person, because the game runs in the
  player's browser. The real-time rule stops slow-motion and offline search, not a live bot.
- **Keys are forever.** The three signer roles are set once. If a key is lost or stolen the fix is a new
  contract and a migration, so back them up and restrict access to the server.
- **Network fees.** Players pay Ethereum gas for the approval and the purchase on top of the IMD price.
- **Legal.** A paid-entry game with a prize is regulated as gambling or a prize contest in many places.
  Get advice for the countries you will serve before opening jackpot play.
- **Not yet tested:** real MetaMask and Rabby extensions, phones, Safari and Firefox, and Ethereum mainnet.
  Everything was verified on the local test chain with the test wallet in Chrome.
