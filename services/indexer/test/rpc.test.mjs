import test from 'node:test';
import assert from 'node:assert/strict';
import { JsonRpcClient } from '../rpc.mjs';

test('JSON-RPC client validates requests, envelopes, size and timeout without network access', async () => {
  const url = 'https://rpc.example.invalid/key-SECRET';
  let mode = 'ok';
  const fetchImpl = async (endpoint, options) => {
    const req = JSON.parse(options.body);
    assert.equal(endpoint, url);
    assert.equal(options.method, 'POST');
    assert.deepEqual(req, { jsonrpc: '2.0', id: req.id, method: 'eth_chainId', params: [] });
    const result = { jsonrpc: '2.0', id: req.id, result: '0x1' };
    if (mode === 'slow') throw new DOMException('endpoint key-SECRET', 'TimeoutError');
    if (mode === 'error') return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32005, message: 'key-SECRET' } });
    if (mode === 'badid') return Response.json({ ...result, id: req.id + 1 });
    if (mode === 'html') return new Response('<html>');
    if (mode === 'http') return Response.json({}, { status: 503 });
    if (mode === 'big') return Response.json({ ...result, result: 'x'.repeat(5000) });
    if (mode === 'stream-error') return new Response(new ReadableStream({
      start(controller) { controller.error(new Error('key-SECRET')); },
    }));
    return Response.json(result);
  };
  assert.throws(() => new JsonRpcClient({ name: 'a', url: 'http://rpc.example.invalid' }), { code: 'CONFIG_INVALID' });
  const client = new JsonRpcClient({ name: 'alpha', url, fetchImpl, maxResponseBytes: 1000 });
  assert.equal(await client.request('eth_chainId'), '0x1');
  const failures = [
    ['error', 'RPC_ERROR'], ['badid', 'RPC_BAD_RESPONSE'], ['html', 'RPC_BAD_RESPONSE'],
    ['http', 'RPC_UNAVAILABLE'], ['big', 'RPC_RESPONSE_TOO_LARGE'], ['slow', 'RPC_UNAVAILABLE'],
    ['stream-error', 'RPC_UNAVAILABLE'],
  ];
  for (const [nextMode, code] of failures) {
    mode = nextMode;
    await assert.rejects(client.request('eth_chainId'), error => {
      assert.equal(error.code, code, mode);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /SECRET/);
      return true;
    });
  }
});
