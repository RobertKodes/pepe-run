import assert from 'node:assert/strict';
import { isAddress } from './lib.mjs';
import { keccakText } from '../backend/protocol/hashing.mjs';
import { initcode } from './deploy.mjs';

export const APPROVE = 'approve(address,uint256)';
export const PURCHASE = 'purchase((address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32),bytes)';
export const SCORE = 'submitScore((address,bytes32,uint256,uint256,bool,bytes32,bytes32,bytes32,uint256),bytes,bytes)';
export const SETTLE = 'settle()';

function same(actual, expected, label) {
  assert.equal(actual?.toLowerCase(), expected?.toLowerCase(), label);
}

function words(data, count) {
  assert.match(data, /^0x[0-9a-f]*$/i);
  assert.equal(data.length, 2 + count * 64, 'ABI data length');
  return (data.slice(2).match(/.{64}/g) || []).map((word) => BigInt('0x' + word));
}

function event(receipt, emitter, signature, indexed, unindexed) {
  const topic = keccakText(signature);
  const matches = receipt.logs.filter((log) => log.address.toLowerCase() === emitter.toLowerCase() && log.topics[0] === topic);
  assert.equal(matches.length, 1, signature);
  const { topics, data } = matches[0];
  assert.equal(topics.length, indexed + 1, signature);
  return [...topics.slice(1).map((value) => words(value, 1)[0]), ...words(data, unindexed)];
}

export function verifyRehearsal(cfg, evidence, records, unit) {
  const { RunVerifier: verifier, RunArcade: arcade } = evidence.contracts;
  assert.ok(isAddress(verifier) && isAddress(arcade), 'both deployed addresses are required');
  const token = cfg.token.address;
  const at = (step, target, signature) => {
    const { tx, receipt } = records[step];
    same(receipt.transactionHash, evidence.transactions[step], step);
    same(tx.hash, receipt.transactionHash, step);
    assert.equal(BigInt(receipt.status), 1n, step);
    same(tx.to, target, step);
    same(receipt.to, target, step);
    if (signature) assert.equal(tx.input.slice(0, 10), keccakText(signature).slice(0, 10), step);
    return { tx, receipt };
  };

  for (const [name, address] of Object.entries(evidence.contracts)) {
    assert.ok(['RunVerifier', 'RunArcade'].includes(name));
    const { tx, receipt } = at('deploy' + name, null);
    same(tx.from, cfg.deployer, name);
    same(receipt.contractAddress, address, name);
    same(tx.input, initcode(name, cfg, verifier), name);
  }

  const buy = (suffix, action, price) => {
    const approval = at('approve' + suffix, token, APPROVE);
    const purchase = at('purchase' + suffix, arcade, PURCHASE);
    const buyer = BigInt(purchase.tx.from);
    same(approval.tx.from, purchase.tx.from, suffix);
    const args = '0x' + approval.tx.input.slice(10);
    assert.deepEqual(words(args, 2), [BigInt(arcade), price], suffix);
    assert.deepEqual(event(approval.receipt, token, 'Approval(address,address,uint256)', 2, 1), [buyer, BigInt(arcade), price]);
    const admission = event(purchase.receipt, arcade, 'AdmissionConsumed(uint256,address,uint256,uint8,uint256,uint256,bytes32,bytes32,bytes32,bytes32)', 3, 7);
    const [entry, wallet, epoch, actualAction, sku] = admission;
    assert.equal(wallet, buyer);
    assert.equal(actualAction, action);
    assert.deepEqual(event(purchase.receipt, arcade, 'Distributed(uint256,uint256,uint256,uint256)', 1, 3), [epoch, price / 2n, price / 4n, price / 4n]);
    if (action === 1n) {
      const [id, player, week, royal, cost] = event(purchase.receipt, arcade, 'EntryPurchased(uint256,address,uint256,bool,uint256)', 3, 2);
      assert.deepEqual([id, player, week, cost], [entry, buyer, epoch, price]);
      return { entry, buyer, epoch, royal, sku };
    }
    if (action === 2n) {
      assert.ok(sku >= 1n && sku <= 20n, 'permanent skin SKU');
      assert.deepEqual(event(purchase.receipt, arcade, 'SkinPurchased(address,uint256,uint256)', 2, 1), [buyer, sku, price]);
    } else {
      assert.equal(sku, 21n);
      assert.deepEqual(event(purchase.receipt, arcade, 'RoyalPurchased(address,uint256,uint256)', 2, 1), [buyer, epoch, price]);
    }
    return { buyer, epoch, sku };
  };

  const skin = buy('Skin', 2n, 5n * unit);
  const royal = buy('Royal', 3n, 10n * unit);
  const entry = buy('Entry', 1n, unit);
  assert.deepEqual([skin.buyer, skin.epoch, skin.sku], [entry.buyer, entry.epoch, entry.sku]);
  assert.deepEqual([royal.buyer, royal.epoch], [entry.buyer, entry.epoch]);
  assert.equal(entry.royal, 1n, 'weekly Royal must apply to the entry');

  const score = event(at('submitScore', arcade, SCORE).receipt, arcade, 'ScoreRecorded(uint256,address,uint256,uint256,bytes32)', 3, 2);
  assert.deepEqual(score.slice(0, 3), [entry.entry, entry.buyer, entry.epoch]);
  const settlement = at('settleWinnerWeek', arcade, SETTLE).receipt;
  assert.deepEqual(event(settlement, arcade, 'WeekSettled(uint256,uint256,address,uint256)', 3, 1), [entry.epoch, entry.entry, entry.buyer, 8n * unit]);
  assert.deepEqual(event(settlement, token, 'Transfer(address,address,uint256)', 2, 1), [BigInt(arcade), entry.buyer, 8n * unit]);

  const rollover = buy('RolloverEntry', 1n, unit);
  assert.equal(rollover.epoch, entry.epoch + 1n);
  assert.equal(rollover.buyer, entry.buyer);
  assert.equal(rollover.sku, skin.sku, 'permanent skin must remain usable');
  assert.equal(rollover.royal, 0n, 'Royal must expire');
  const empty = at('settleEmptyWeekRollover', arcade, SETTLE).receipt;
  assert.deepEqual(event(empty, arcade, 'JackpotRolledOver(uint256,uint256,uint256)', 2, 1), [rollover.epoch, rollover.epoch + 1n, unit / 2n]);
}
