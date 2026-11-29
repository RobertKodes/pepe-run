import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { encodeWord, decodeSingle, MAINNET_IMD } from '../../services/indexer/abi.mjs';
import { encodeCall } from '../../web/js/chain/abi.mjs';
import { purchaseCalldata } from '../../web/js/chain/purchase.mjs';
import { signTransaction } from '../../services/settlement/codec.mjs';
import EVM from './vendor/ethereumjs.cjs';

const { Common, Mainnet, Hardfork, createVM, runTx, createBlock, createLegacyTx, createTxFromRLP,
  createAccount, createAddressFromString, bytesToHex, hexToBytes } = EVM;
const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const hex = n => '0x' + BigInt(n).toString(16);
const addr = createAddressFromString;
const txGas = 8_000_000n;
const base = 1_000_000_000n;

// The RPC boundary models canonical block production and explicit finality. All transaction
// execution, signatures, contract storage changes and event logs are EthereumJS EVM results.
export async function localChain(timestamp) {
  const fixture = JSON.parse(await read('./fixture-imd.json'));
  assert.equal(createHash('sha256').update(await read('./FixtureIMD.sol')).digest('hex'), fixture.sourceSha256);
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const state = vm.stateManager;
  await state.putCode(addr(MAINNET_IMD), hexToBytes(fixture.runtimeBytecode));
  const blocks = [], receipts = new Map(), transactions = new Map();
  let finalized = 0, branch = 0, queue = Promise.resolve();
  const tip = () => blocks.at(-1);
  const serialized = task => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  function header(time) {
    return createBlock({ header: { number: BigInt(blocks.length), timestamp: BigInt(time),
      parentHash: tip()?.block.hash(), extraData: hexToBytes('0x' + branch.toString(16).padStart(8, '0')), baseFeePerGas: base, gasLimit: 30_000_000n } }, { common });
  }
  async function append(block, tx, result) {
    const root = await state.getStateRoot();
    const hash = bytesToHex(block.hash()), number = hex(block.header.number);
    const logs = (result?.execResult.logs ?? []).map(([address, topics, data], index) => ({
      address: bytesToHex(address), topics: topics.map(bytesToHex), data: bytesToHex(data),
      blockHash: hash, blockNumber: number, logIndex: hex(index),
      transactionIndex: '0x0', transactionHash: bytesToHex(tx.hash()), removed: false,
    }));
    const summary = { number, hash, parentHash: bytesToHex(block.header.parentHash),
      timestamp: hex(block.header.timestamp), baseFeePerGas: hex(base), transactions: tx ? [bytesToHex(tx.hash())] : [] };
    blocks.push({ block, root, summary, logs });
    return { blockHash: hash, blockNumber: number, logs };
  }
  await append(header(timestamp));

  function findBlock(tag = 'latest') {
    if (tag === 'latest' || tag === 'pending') return tip();
    if (tag === 'finalized') return blocks[finalized];
    if (typeof tag === 'object') {
      const found = blocks.find(b => b.summary.hash === tag.blockHash);
      if (!found) throw new Error('Fixture block hash is unknown');
      return found;
    }
    const found = blocks[Number(tag)];
    if (!found) throw new Error('Fixture block number is unknown');
    return found;
  }
  async function at(block, action) {
    await state.setStateRoot(block.root);
    try { return await action(); }
    finally { await state.setStateRoot(tip().root); }
  }
  async function send(tx) {
    const hash = bytesToHex(tx.hash());
    if (receipts.has(hash)) return hash;
    const block = header(Number(tip().block.header.timestamp) + 1);
    const result = await runTx(vm, { tx, block });
    const placement = await append(block, tx, result);
    const to = tx.to?.toString() ?? null;
    receipts.set(hash, { ...placement, transactionHash: hash, transactionIndex: '0x0', to,
      status: result.execResult.exceptionError ? '0x0' : '0x1', contractAddress: result.createdAddress?.toString() ?? null });
    transactions.set(hash, { hash, to, from: tx.getSenderAddress().toString(),
      input: bytesToHex(tx.data), blockHash: placement.blockHash, blockNumber: placement.blockNumber });
    return hash;
  }
  async function call(block, { to, from, data }) {
    return at(block, async () => {
      await vm.evm.journal.cleanup();
      await state.checkpoint();
      try {
        const { execResult } = await vm.evm.runCall({
          ...(from ? { caller: addr(from), origin: addr(from) } : {}), block: block.block,
          to: addr(to), data: hexToBytes(data), gasLimit: txGas,
        });
        if (execResult.exceptionError) throw new Error('Fixture eth_call reverted ' + bytesToHex(execResult.returnValue));
        return { data: bytesToHex(execResult.returnValue), gas: execResult.executionGasUsed + 30_000n };
      } finally {
        await state.revert();
        await vm.evm.journal.cleanup();
      }
    });
  }

  const rpc = (method, params = []) => serialized(async () => {
    const [x, y] = params;
    switch (method) {
      case 'eth_chainId': return '0x1';
      case 'eth_getBlockByNumber': return findBlock(x).summary;
      case 'eth_getBlockByHash': return findBlock({ blockHash: x }).summary;
      case 'eth_getCode': return at(findBlock(y), async () => bytesToHex(await state.getCode(addr(x))));
      case 'eth_getTransactionCount': return at(findBlock(y), async () => hex((await state.getAccount(addr(x)))?.nonce ?? 0n));
      case 'eth_getBalance': return at(findBlock(y), async () => hex((await state.getAccount(addr(x)))?.balance ?? 0n));
      case 'eth_getTransactionReceipt': return receipts.get(x) ?? null;
      case 'eth_getTransactionByHash': return transactions.get(x) ?? null;
      case 'eth_sendRawTransaction': return send(createTxFromRLP(hexToBytes(x), { common }));
      case 'eth_call': return (await call(findBlock(y), x)).data;
      case 'eth_estimateGas': return hex((await call(findBlock(y), x)).gas);
      case 'eth_maxPriorityFeePerGas': return hex(base);
      case 'eth_getLogs': {
        const from = Number(x.fromBlock), to = Number(x.toBlock);
        return blocks.slice(from, to + 1).flatMap(b => b.logs).filter(log => log.address === x.address &&
          x.topics.every((topic, index) => topic == null || (Array.isArray(topic) ? topic.includes(log.topics[index]) : topic === log.topics[index])));
      }
      default: throw new Error('Unexpected fixture method ' + method);
    }
  });

  async function tx(signer, to, data) {
    const nonce = BigInt(await rpc('eth_getTransactionCount', [signer.address, 'latest']));
    const { raw } = await signTransaction({ chainId: 1, nonce, tip: base, fee: base * 10n, gas: txGas, to, data }, signer);
    const receipt = receipts.get(await rpc('eth_sendRawTransaction', [raw]));
    assert.equal(receipt.status, '0x1');
    return receipt;
  }
  async function deploy(signer, name, args = []) {
    const artifact = JSON.parse(await read(`../../deployments/compiled/${name}.json`));
    const nonce = BigInt(await rpc('eth_getTransactionCount', [signer.address, 'latest']));
    const tx = createLegacyTx({ data: artifact.creationBytecode + args.map(value => encodeWord('address', value)).join(''),
      nonce, gasLimit: txGas, gasPrice: base * 10n }, { common }).sign(signer.priv);
    const receipt = receipts.get(await serialized(() => send(tx)));
    assert.equal(receipt.status, '0x1', name + ' contract construction');
    return receipt;
  }
  async function network(body) {
    const { id, method, params } = JSON.parse(body);
    try { return Response.json({ jsonrpc: '2.0', id, result: await rpc(method, params) }); }
    catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: error.message } });
    }
  }
  async function finalize() {
    for (let i = 0; i < 3; i++) await append(header(Number(tip().block.header.timestamp) + 1));
    finalized = blocks.length - 1;
  }
  return {
    rpc, network, deploy, finalize, tx,
    async rewind(height) {
      await serialized(async () => {
        assert.ok(blocks[height]);
        for (const { summary } of blocks.splice(height + 1)) {
          for (const hash of summary.transactions) {
            receipts.delete(hash);
            transactions.delete(hash);
          }
        }
        finalized = Math.min(finalized, height);
        branch++;
        await state.setStateRoot(tip().root);
      });
    },
    async fund(signer) {
      await state.putAccount(addr(signer.address), createAccount({ balance: 10n ** 20n }));
      tip().root = await state.getStateRoot();
    },
    async advance(to, { minHeight = 0 } = {}) {
      while (blocks.length < minHeight - 3) await append(header(Number(tip().block.header.timestamp) + 1));
      await append(header(to));
      await finalize();
    },
    async tokenRead(name, types = [], values = []) {
      return BigInt(decodeSingle('uint256', await rpc('eth_call', [{ to: MAINNET_IMD, data: encodeCall(name + '(' + types.join(',') + ')', types, values) }, 'latest'])));
    },
    buy: (wallet, ledger, quote) => tx(wallet, ledger, purchaseCalldata(quote)),
    mint: (signer, to, amount) => tx(signer, MAINNET_IMD, encodeCall('mint(address,uint256)', ['address', 'uint256'], [to, amount])),
    approve: (signer, to, amount) => tx(signer, MAINNET_IMD, encodeCall('approve(address,uint256)', ['address', 'uint256'], [to, amount])),
  };
}
