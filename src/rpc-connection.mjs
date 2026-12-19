import { Connection } from '@solana/web3.js';
import { createRpcFetch } from './rpc.mjs';

// Dashboard reads and discovery can create several connections. They must share
// one request allowance for an endpoint within this process.
const transports = new Map();
export const isPublicSolanaRpc = url => /^api\.(mainnet(?:-beta)?|devnet|testnet)\.solana\.com$/.test(new URL(url).hostname);

export function createRpcConnectionFactory({ ConnectionClass = Connection, fetchFactory = createRpcFetch, cache = new Map() } = {}) {
  return config => {
    const url = new URL(config.rpcHttpUrl).toString();
    let transport = cache.get(url);
    if (!transport) {
      transport = fetchFactory(isPublicSolanaRpc(url) ? {} : {
        maxConcurrent: 8, minIntervalMs: 0, totalLimit: Infinity, methodLimit: Infinity,
      });
      cache.set(url, transport);
    }
    return new ConnectionClass(config.rpcHttpUrl, {
      commitment: 'confirmed', wsEndpoint: config.rpcWsUrl,
      confirmTransactionInitialTimeout: config.confirmationTimeoutMs,
      disableRetryOnRateLimit: true, fetch: transport,
    });
  };
}

export const createRpcConnection = createRpcConnectionFactory({ cache: transports });
