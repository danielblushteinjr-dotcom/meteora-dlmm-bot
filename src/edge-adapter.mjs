import { createRequire } from 'node:module';
import { PublicKey, AddressLookupTableAccount, AddressLookupTableProgram } from '@solana/web3.js';
import { validateEdgeRangeAuthorization, EDGE_STRATEGY } from './edge-range.mjs';
import { getEdgeMode } from './edge-mode-store.mjs';
import { buildEqualEdgeRange } from './equal-edge-adapter.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm');
const lookupCache = new WeakMap();
const wait = message => Object.assign(new Error(message), { code: 'EDGE_WAIT' });

export function edgePlanFields(mode) {
  return { edgeFollow: true, placement: 'edge-range', edgeModeId: mode.id, edgeModeRevision: mode.revision,
    edgeModePortfolioFingerprint: mode.portfolioFingerprint, edgeWidth: mode.width, conversionPolicy: 'full', ...EDGE_STRATEGY };
}

/** Existing Meteora public lookup table; no account is created or modified. */
export async function loadEdgeLookupTables(connection) {
  const cached = lookupCache.get(connection);
  if (cached && Date.now() - cached.at < 300_000) return cached.tables;
  const address = new PublicKey(sdk.ALT_ADDRESS['mainnet-beta']);
  const account = await connection.getAccountInfo(address, 'confirmed');
  if (!account || !account.owner.equals(AddressLookupTableProgram.programId)) throw wait('The Meteora transaction lookup table is unavailable.');
  const table = new AddressLookupTableAccount({ key: address, state: AddressLookupTableAccount.deserialize(account.data) });
  if (!table.isActive()) throw wait('The Meteora transaction lookup table is inactive.');
  const tables = [table]; lookupCache.set(connection, { at: Date.now(), tables }); return tables;
}

export async function buildManagedEdgeRange({ connection, pool, descriptor, owner, config, current, args }) {
  const mode = args.edgeModeAuthorization;
  validateEdgeRangeAuthorization(mode, { owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: current.address });
  const check = args.assertEdgeModeAuthorized ?? (() => {
    const latest = getEdgeMode(config, current.address);
    if (!latest?.enabled || latest.id !== mode.id || latest.revision !== mode.revision || latest.width !== mode.width ||
        latest.portfolioFingerprint !== mode.portfolioFingerprint || latest.strategyVersion !== 4 || latest.distribution !== 'equal-value' ||
        latest.movement !== 'recenter' || latest.targetPolicy !== 'post-swap-center') throw Object.assign(new Error('Edge-range mode changed.'), { code: 'EDGE_MODE_CHANGED' });
    return true;
  });
  if (await check() !== true) throw Object.assign(new Error('Edge-range mode changed.'), { code: 'EDGE_MODE_CHANGED' });
  try {
    return await buildEqualEdgeRange({ connection, pool, descriptor, owner, config, current, args,
      assertEdgeModeAuthorized: check });
  } catch (error) {
    if (['INSUFFICIENT_BIN_FUNDING', 'TRANSACTION_PACKET_TOO_LARGE', 'SWAP_QUOTE_INSUFFICIENT_LIQUIDITY'].includes(error?.code)) {
      throw Object.assign(new Error(error.message), { code: 'EQUAL_WAIT' });
    }
    throw error;
  }
}
