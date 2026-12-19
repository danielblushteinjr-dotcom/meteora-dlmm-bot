import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpcConnectionFactory, isPublicSolanaRpc } from '../src/rpc-connection.mjs';
import { createRpcFetch } from '../src/rpc.mjs';

class FakeConnection {
  constructor(url, options) { this.url = url; this.options = options; }
}
const config = { rpcHttpUrl: 'https://api.mainnet-beta.solana.com', rpcWsUrl: 'wss://api.mainnet-beta.solana.com', confirmationTimeoutMs: 60000 };

test('worker and dashboard connection factories share one process transport for each canonical endpoint', () => {
  const options = [];
  const create = createRpcConnectionFactory({ ConnectionClass: FakeConnection,
    fetchFactory: settings => { options.push(settings); return () => {}; } });
  const a = create(config), b = create({ ...config, rpcHttpUrl: config.rpcHttpUrl + '/', rpcWsUrl: 'wss://stream.invalid' });
  assert.equal(options.length, 1);
  assert.equal(a.options.fetch, b.options.fetch);
  assert.equal(b.options.wsEndpoint, 'wss://stream.invalid');
  assert.equal(a.options.disableRetryOnRateLimit, true);
  assert.equal(a.options.confirmTransactionInitialTimeout, 60000);
  assert.deepEqual(options[0], {});
});

test('dedicated endpoints retain their fast policy and never share transport with other credentials or endpoints', () => {
  const settings = [];
  const create = createRpcConnectionFactory({ ConnectionClass: FakeConnection,
    fetchFactory: options => { settings.push(options); return () => {}; } });
  const a = create({ ...config, rpcHttpUrl: 'https://rpc.invalid/?api-key=first' });
  const b = create({ ...config, rpcHttpUrl: 'https://rpc.invalid/?api-key=second' });
  const c = create(config);
  assert.notEqual(a.options.fetch, b.options.fetch);
  assert.notEqual(a.options.fetch, c.options.fetch);
  assert.deepEqual(settings[0], { maxConcurrent: 8, minIntervalMs: 0, totalLimit: Infinity, methodLimit: Infinity });
  assert.equal(isPublicSolanaRpc('https://api.mainnet.solana.com'), true);
  assert.equal(isPublicSolanaRpc('https://api.devnet.solana.com'), true);
  assert.equal(isPublicSolanaRpc('https://api.mainnet.solana.com.evil.invalid'), false);
});

test('a dashboard 429 cools down every connection to that endpoint without replaying the request', async () => {
  let calls = 0;
  const create = createRpcConnectionFactory({ ConnectionClass: FakeConnection,
    fetchFactory: options => createRpcFetch({ ...options, now: () => 0, minIntervalMs: 0,
      fetchImpl: async () => { calls++; return new Response('limited', { status: 429, headers: { 'retry-after': '10' } }); } }) });
  const a = create(config), b = create(config);
  const request = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [] }) };
  await assert.rejects(a.options.fetch(config.rpcHttpUrl, request), { code: 'RPC_RATE_LIMITED' });
  await assert.rejects(b.options.fetch(config.rpcHttpUrl, request), { code: 'RPC_RATE_LIMITED' });
  assert.equal(calls, 1);
});
