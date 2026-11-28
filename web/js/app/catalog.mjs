// Shop catalogue. IDs/names match media/characters/characters.json and RunArcade SKUs:
// 0 Classic (free), 1..20 permanent skins (5 IMD each), 21 Royal weekly pass (10 IMD).
import { ACTION, PRICE_UNITS, SPLIT_BPS, SINK, DEV } from '../chain/contract.mjs';

export const SKU_CLASSIC = 0, SKU_PERMANENT_LAST = 20, SKU_ROYAL = 21;
const NAMES = ['Classic', 'Ninja', 'Cyber', 'Illuminati', 'Dragon', 'Pirate', 'Astronaut', 'Viking', 'Wizard', 'Punk',
  'Zombie', 'Pharaoh', 'Knight', 'Robot', 'Skater', 'Magma', 'Frost', 'Phantom', 'Diamond', 'Tycoon', 'Samurai'];
export const SKINS = Object.freeze(NAMES.map((name, id) => Object.freeze({ id, name, tier: id === 0 ? 'free' : 'permanent',
  priceImd: id === 0 ? 0 : Number(PRICE_UNITS[ACTION.SKIN]) })));
export const PERMANENT_SKINS = Object.freeze(SKINS.filter((s) => s.tier === 'permanent'));
export const PRICES_IMD = Object.freeze({ entry: Number(PRICE_UNITS[ACTION.ENTRY]), skin: Number(PRICE_UNITS[ACTION.SKIN]), royal: Number(PRICE_UNITS[ACTION.ROYAL]) });
export const SPLIT = SPLIT_BPS;
export { SINK, DEV, ACTION };

export const DISCLOSURES = Object.freeze({
  split: 'Every purchase: 50% weekly jackpot · 25% to ' + SINK + ' (25% leaves circulation; totalSupply unchanged) · 25% developer ' + DEV + '.',
  royal: 'Royal: 10 IMD, one extra life (one revive) per run for the current week only. It expires when the week closes, is not retroactive (only entries bought after the Royal purchase finalizes carry it) and is a real gameplay advantage in the paid ranking.',
  skins: 'Skins are permanent and cosmetic: same hitbox, same physics, no score effect.',
  settlement: 'Highest verified score wins 100% of the weekly pot; ties go to the lower entry ID; no verified score rolls the whole pot to next week. Anyone may trigger settlement; settlement bots run permissionlessly and cannot choose winners.',
  verification: 'Scores count only after an independent replay verifier and a separate score signer both attest the server-recorded run before the week deadline, and the score is recorded in a finalized Ethereum block (about 13 minutes). Signers are operated by named operators; the owner cannot change scores, winners, prices, fees or the developer wallet, and cannot withdraw the jackpot.',
});

/** Inventory view from a finalized on-chain read ({skins:[ids], royal:boolean}); nothing else grants ownership. */
export function ownedView(inventory) {
  const owned = new Set([0]);
  if (inventory && Array.isArray(inventory.skins)) for (const id of inventory.skins) if (Number.isInteger(id) && id >= 1 && id <= 20) owned.add(id);
  return Object.freeze({ owned, royal: inventory?.royalActive === true, source: inventory ? 'chain-finalized' : 'not-connected' });
}
