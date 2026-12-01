# PEPE RUN: launch checklist

Who does what to take PEPE RUN from this repository to a live game with the weekly IMD jackpot.
Two people are involved: the **owner** (the project's founder, holds the developer wallet) and the
**operator** (the technical person who runs the server).

## What the owner provides

| # | Item | Why |
| --- | --- | --- |
| 1 | A domain name for the game | Players open the game there |
| 2 | A small server, or the budget for one (about 5 to 10 USD a month) | The game needs a program running all the time |
| 3 | An Ethereum mainnet RPC URL (free tier of Alchemy or Infura is enough to start) | The server reads and writes Ethereum through it |
| 4 | The wallet that will own the contract | It can pause new purchases, nothing else. Default: the developer wallet `0x83027AD9d0D5374335086c539dADD1db983441B0` |
| 5 | The launch on IMD (step 3 below) and its fee | Deploys the two contracts |
| 6 | A little ETH for the relay wallet (0.05 ETH is a good start) | Pays the network fee for recording scores and weekly payouts |
| 7 | A legal check for the countries the game will serve | Paid entry plus a prize is regulated in many places |

The owner never needs to share a private key or seed phrase with anyone.

## The steps

1. **Operator: put the free game online.** Install Node 22.13 or newer on the server, clone this
   repository, then `npm run site` and `npm start` behind HTTPS on the domain. Free practice and the
   practice leaderboard work immediately. The server creates its own signing keys on first start in
   `secrets/keys.json`.
2. **Operator: back up `secrets/keys.json` offline** and enable the setup page once:
   `PEPERUN_ADMIN_NAME=<name> PEPERUN_ADMIN_PASSWORD=<password> npm run set-login`, then restart.
3. **Owner: start the launch.** The operator opens `https://<domain>/setup`, signs in and copies the
   launch brief from step 2 of that page. The owner pastes it as the brief of an IMD launch
   (contracts only, no token, Ethereum mainnet) and pays for it.
4. **Owner: send back what the launch returns**: the RunArcade address (and the deployment block if given).
5. **Operator: check it.** On the setup page, paste the RPC URL and the RunArcade address and press
   Check. The page verifies the on-chain code against this repository byte for byte.
6. **Owner: set the signer roles, once.** The setup page shows an Etherscan link and three addresses.
   The owner connects the owner wallet on Etherscan, opens `configureRoles`, pastes the three
   addresses in order and confirms. This is permanent.
7. **Owner: fund the relay wallet** shown on the setup page with a little ETH.
8. **Operator: press Check again, then "Switch jackpot play on".** The site starts selling runs,
   skins and Royal Pepe immediately.
9. **Both: one real run before announcing.** Buy a 1 IMD run with MetaMask or Rabby, play it, and
   check on Etherscan that the score was recorded and the purchase was split 50 / 25 / 25.

## What can go wrong, and what happens

- **The launch compiles the contracts differently or changes the source.** The Check in step 5 fails
  and nothing can be sold. Cost: the launch fee. Fix: launch again from the pinned commit.
- **The wrong addresses are pasted in step 6.** The roles can never be changed, so that contract is
  unusable and must be launched again. The setup page refuses to go live with it.
- **The keys file is lost after step 6.** No score can be signed any more. The fix is a new contract.
  Keep the offline backup.
- **The relay wallet runs out of ETH.** Scores are still verified and signed; players are offered a
  button to record their own score, and anyone can settle the week. Top the wallet up.

## Not tested yet

Real MetaMask and Rabby extensions, phones, Safari and Firefox, and Ethereum mainnet. Everything was
verified on a local test chain with test IMD. Step 9 is the first real-money test.
