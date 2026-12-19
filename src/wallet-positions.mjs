import { createRequire } from 'node:module';
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { inspectPool, inspectMintAccount, DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { normalizePoolDescriptor, NATIVE_SOL_MINT, USDC_MINT } from './pool-config.mjs';
import { createRpcConnection } from './rpc-connection.mjs';
import { redactError } from './bot-config.mjs';
import { requiredPositionBinArrayKeys } from './position-bin-coverage.mjs';
import { getUsdValuation, assertUsdValuation } from './usd-pricing.mjs';

const require = createRequire(import.meta.url);
const sdk = require('@meteora-ag/dlmm');
const BN = require('bn.js');
const DLMM = sdk.default ?? sdk;
const Q64 = 1n << 64n;
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const rawString = value => {
  const result = String(value);
  if (!/^\d+$/.test(result)) throw new Error('The SDK returned an invalid public token amount.');
  return result;
};

function readOnlyConnection(config) {
  return createRpcConnection(config);
}

/** One owner-filtered scan; all other reads are deduplicated account batches. */
async function discover({ config, connection,
  programClient, scanPositions, wrapPosition = sdk.wrapPosition, decodeAccount = sdk.decodeAccount,
  processPosition = (...args) => DLMM.processPosition(...args), clockDecoder = data => sdk.ClockLayout.decode(data),
  inspectPoolFn = inspectPool, usdValuationReader = getUsdValuation } = {}) {
  if (!config?.ownerPublicKey) throw new Error('A configured public wallet owner is required for position discovery.');
  const owner = new PublicKey(config.ownerPublicKey);
  connection ??= readOnlyConnection(config);
  const program = programClient ?? sdk.createProgram(connection, { cluster: 'mainnet-beta' });
  if (text(program.programId) !== DLMM_PROGRAM_ADDRESS) throw new Error('Wallet discovery requires the Meteora mainnet DLMM program.');
  const finish = async positions => {
    const native = await connection.getBalance(owner, 'confirmed');
    if (!Number.isSafeInteger(native) || native < 0) throw new Error('The RPC returned an unsafe native SOL balance.');
    return { owner: owner.toBase58(), nativeLamports: String(native), positions,
      scannedAt: new Date().toISOString(), complete: true };
  };
  const filters = [sdk.positionV2Filter(), sdk.positionOwnerFilter(owner)];
  const accounts = scanPositions ? await scanPositions({ connection, program, owner, filters })
    : await sdk.chunkedGetProgramAccounts(connection, program.programId, filters, 100);
  if (!Array.isArray(accounts)) throw new Error('The wallet position scan did not complete.');
  if (accounts.length === 0) return finish([]);

  const records = [];
  const seenAddresses = new Set();
  for (const item of accounts) {
    const address = new PublicKey(item.pubkey).toBase58();
    if (seenAddresses.has(address)) throw new Error('Wallet discovery returned a duplicate position account.');
    seenAddresses.add(address);
    if (!item.account || text(item.account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('The owner-filtered scan returned a position with another program owner.');
    const bytes = item.account.data;
    if (!Buffer.isBuffer(bytes) || bytes.length < 72 || !bytes.subarray(0, 8).equals(Buffer.from(sdk.getAccountDiscriminator('positionV2')))) {
      throw new Error('The owner-filtered scan returned an unrecognized position account.');
    }
    const rawOwner = new PublicKey(bytes.subarray(40, 72)).toBase58();
    const poolAddress = new PublicKey(bytes.subarray(8, 40)).toBase58();
    if (rawOwner !== owner.toBase58()) throw new Error('The owner-filtered scan returned another wallet\'s position.');
    const row = { address, owner: rawOwner, poolAddress, pool: null, eligible: false, reason: null,
      hasLiquidity: false, fundedBinCount: 0, fundedBinIds: [], minBinId: null, maxBinId: null,
      allocatedMinBinId: null, allocatedMaxBinId: null, amountXRaw: null, amountYRaw: null,
      feeXRaw: null, feeYRaw: null, feeOwner: null, lockReleasePoint: null, locked: false,
      liquidityUsdMicro: null, liquidityValuationAvailable: false, liquidityValuedAt: null,
      liquidityValuationSource: null, liquidityValuationReason: 'Position balances are unavailable.' };
    let wrapped = null;
    try {
      wrapped = wrapPosition(program, new PublicKey(address), item.account);
      if (text(wrapped.owner()) !== rawOwner || text(wrapped.lbPair()) !== poolAddress) throw new Error('Decoded position identity differs from its verified raw account.');
      const lower = wrapped.lowerBinId().toNumber(), upper = wrapped.upperBinId().toNumber();
      if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower || upper - lower + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) {
        throw new Error('Position allocation exceeds supported SDK coverage.');
      }
      const ids = wrapped.liquidityShares().flatMap((share, index) => share.isZero() ? [] : [lower + index]);
      if (ids.some(id => id > upper)) throw new Error('Position liquidity extends outside its allocation.');
      Object.assign(row, { hasLiquidity: ids.length > 0, fundedBinCount: ids.length, fundedBinIds: ids,
        minBinId: ids[0] ?? lower, maxBinId: ids.at(-1) ?? upper, allocatedMinBinId: lower, allocatedMaxBinId: upper,
        feeOwner: text(wrapped.feeOwner()), lockReleasePoint: rawString(wrapped.lockReleasePoint()) });
    } catch (error) { row.reason = redactError(error, config); wrapped = null; }
    records.push({ row, wrapped });
  }

  const cache = new Map();
  async function fetchAccounts(keys) {
    const unique = [...new Map(keys.map(key => [text(key), key instanceof PublicKey ? key : new PublicKey(key)])).values()]
      .filter(key => !cache.has(key.toBase58()));
    for (let index = 0; index < unique.length; index += 100) {
      const chunk = unique.slice(index, index + 100);
      const values = await connection.getMultipleAccountsInfo(chunk, 'confirmed');
      if (!Array.isArray(values) || values.length !== chunk.length) throw new Error('Wallet discovery received an incomplete account batch.');
      values.forEach((value, offset) => cache.set(chunk[offset].toBase58(), value));
    }
  }
  const pools = new Map(records.map(({ row }) => [row.poolAddress, { state: null, descriptor: null, reason: null }]));
  await fetchAccounts([SYSVAR_CLOCK_PUBKEY, ...pools.keys()]);
  const clockAccount = cache.get(SYSVAR_CLOCK_PUBKEY.toBase58());
  if (!clockAccount?.data) throw new Error('A confirmed chain Clock is required to verify position locks.');
  const clock = clockDecoder(clockAccount.data);
  const mintKeys = [];
  for (const [address, pool] of pools) {
    try {
      const account = cache.get(address);
      if (!account || text(account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('The position\'s pool is missing or has another program owner.');
      pool.state = decodeAccount(program, 'lbPair', account.data);
      mintKeys.push(pool.state.tokenXMint, pool.state.tokenYMint);
    } catch (error) { pool.reason = redactError(error, config); }
  }
  await fetchAccounts(mintKeys);
  const cachedConnection = {
    getAccountInfo: async key => {
      if (!cache.has(text(key))) throw new Error('Unverified pool inspection account.');
      return cache.get(text(key));
    },
    getMultipleAccountsInfo: async keys => keys.map(key => {
      if (!cache.has(text(key))) throw new Error('Unverified pool inspection mint metadata.');
      return cache.get(text(key));
    }),
  };
  for (const [address, pool] of pools) {
    if (pool.reason) continue;
    try {
      pool.descriptor = normalizePoolDescriptor(await inspectPoolFn(cachedConnection, address, { programClient: program }));
      if (pool.descriptor.address !== address || pool.descriptor.tokenX !== text(pool.state.tokenXMint) || pool.descriptor.tokenY !== text(pool.state.tokenYMint)) {
        throw new Error('Pool metadata does not match its verified raw account.');
      }
      const metadataX = inspectMintAccount(pool.state.tokenXMint, cache.get(text(pool.state.tokenXMint)));
      const metadataY = inspectMintAccount(pool.state.tokenYMint, cache.get(text(pool.state.tokenYMint)));
      if (metadataX.program !== pool.descriptor.programX || metadataY.program !== pool.descriptor.programY ||
          metadataX.decimals !== pool.descriptor.decimalsX || metadataY.decimals !== pool.descriptor.decimalsY) {
        throw new Error('Verified pool token metadata differs from the live mint accounts.');
      }
      pool.mintX = metadataX.mint; pool.mintY = metadataY.mint;
    } catch (error) { pool.descriptor = null; pool.reason = redactError(error, config); }
  }

  const binKeys = [];
  for (const record of records) {
    const pool = pools.get(record.row.poolAddress);
    record.row.pool = pool.descriptor;
    if (!record.row.reason && pool.reason) record.row.reason = pool.reason;
    if (record.wrapped && pool.descriptor) {
      try {
        record.binKeys = requiredPositionBinArrayKeys(record.wrapped, program.programId);
        binKeys.push(...record.binKeys);
      } catch (error) { record.row.reason ??= redactError(error, config); }
    }
  }
  await fetchAccounts(binKeys);
  const binMap = new Map();
  const binErrors = new Map();
  for (const key of new Set(binKeys.map(text))) {
    try {
      const account = cache.get(key);
      if (!account || text(account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('A position bin-array account is missing or has another program owner.');
      binMap.set(key, decodeAccount(program, 'binArray', account.data));
    } catch (error) { binErrors.set(key, redactError(error, config)); }
  }
  // Value every position independently, but share the same verified pool price
  // within this scan. Missing USD pricing never changes trading eligibility.
  const valuations = new Map();
  const poolValuation = async pool => {
    const address = pool.descriptor.address;
    if (!valuations.has(address)) {
      const pending = (async () => {
        if (![pool.descriptor.tokenX, pool.descriptor.tokenY].some(mint => [NATIVE_SOL_MINT, USDC_MINT].includes(mint))) {
          return { available: false, reason: 'This token pair has no verified USD anchor.' };
        }
        try {
          if (!Number.isSafeInteger(pool.state.activeId) || !Number.isSafeInteger(pool.state.binStep) || pool.state.binStep <= 0) {
            throw new Error('Verified pool price metadata is unavailable.');
          }
          const activePriceQ64Raw = sdk.getQPriceFromId(new BN(pool.state.activeId), new BN(pool.state.binStep)).toString();
          const now = Date.now();
          const valuation = await usdValuationReader({ connection, pool: pool.descriptor, activePriceQ64Raw, now });
          if (!valuation?.available) return { available: false, reason: 'A fresh verified USD estimate is unavailable.' };
          assertUsdValuation(valuation, { pool: pool.descriptor, activePriceQ64Raw, now });
          return valuation;
        } catch (error) { return { available: false, reason: redactError(error, config) }; }
      })();
      valuations.set(address, pending);
    }
    return valuations.get(address);
  };
  for (const { row, wrapped, binKeys: positionBins } of records) {
    const pool = pools.get(row.poolAddress);
    if (!wrapped || !pool.descriptor || !positionBins) continue;
    const currentPoint = pool.state.activationType === sdk.ActivationType.Slot ? clock.slot
      : pool.state.activationType === sdk.ActivationType.Timestamp ? clock.unixTimestamp : null;
    const release = wrapped.lockReleasePoint();
    row.locked = !release.isZero() && (!currentPoint || release.gt(currentPoint));
    const ownedFees = row.feeOwner === PublicKey.default.toBase58() || row.feeOwner === owner.toBase58();
    row.reason ??= !ownedFees ? 'Fees belong to another wallet.' : row.locked ? 'Position liquidity is timelocked and cannot be rebalanced yet.'
      : !row.hasLiquidity ? 'The position has no funded liquidity.'
      : row.maxBinId - row.minBinId + 1 > 512 ? 'The funded range exceeds supported native rebalance coverage.' : null;
    const missing = positionBins.find(key => binErrors.has(text(key)));
    if (missing) { row.reason ??= binErrors.get(text(missing)); continue; }
    if (positionBins.some(key => text(binMap.get(text(key))?.lbPair) !== row.poolAddress)) {
      row.reason ??= 'A position bin array belongs to another pool.'; continue;
    }
    try {
      const data = await processPosition(program, pool.state, clock, wrapped, pool.mintX, pool.mintY, null, null, binMap);
      if (!data || text(data.owner) !== owner.toBase58()) throw new Error('SDK position totals could not be independently associated with this owner.');
      row.amountXRaw = rawString(data.totalXAmount); row.amountYRaw = rawString(data.totalYAmount);
      row.feeXRaw = rawString(data.feeX); row.feeYRaw = rawString(data.feeY);
      row.eligible = row.reason === null;
      const valuation = await poolValuation(pool);
      row.liquidityValuationReason = valuation.available ? null : valuation.reason;
      if (valuation.available) {
        // Principal only. Unclaimed fee assets remain separate from this total.
        row.liquidityUsdMicro = ((BigInt(row.amountXRaw) * valuation.xUsdMicroPerRawQ64 +
          BigInt(row.amountYRaw) * valuation.yUsdMicroPerRawQ64) / Q64).toString();
        row.liquidityValuationAvailable = true;
        row.liquidityValuedAt = new Date(valuation.asOfMs).toISOString();
        row.liquidityValuationSource = valuation.source ?? null;
      }
    } catch (error) { row.reason ??= redactError(error, config); }
  }
  return finish(records.map(record => record.row));
}

export async function discoverWalletPositions(options = {}) {
  try { return await discover(options); }
  catch (error) {
    const safe = new Error(redactError(error, options.config));
    safe.name = 'WalletPositionDiscoveryError';
    if (typeof error?.code === 'number' || error?.code === 'RPC_RATE_LIMITED') safe.code = error.code;
    if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0) safe.retryAfterMs = error.retryAfterMs;
    throw safe;
  }
}
