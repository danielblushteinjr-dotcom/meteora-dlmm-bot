import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { readBotConfig } from '../src/bot-config.mjs';
import { DEFAULT_POOL, normalizePoolDescriptor, sideForAsset, NATIVE_SOL_MINT, USDC_MINT,
  CLASSIC_TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '../src/pool-config.mjs';
import { getUsdValuation, assertUsdValuation, quoteTokenFeesUsdMicro, shouldClaimTokenFees,
  quoteNativeSolFeesUsdMicro, shouldClaimNativeSolFees } from '../src/usd-pricing.mjs';
const Q64 = 1n << 64n;
const address = () => Keypair.generate().publicKey.toBase58();
const custom = change => normalizePoolDescriptor({ address: address(), tokenX: address(), tokenY: address(),
  decimalsX: 8, decimalsY: 3, programX: CLASSIC_TOKEN_PROGRAM, programY: TOKEN_2022_PROGRAM, ...change });

test('custom pool configuration requires exact metadata and maps native SOL on either side', () => {
  const pool = custom({ tokenY: NATIVE_SOL_MINT, decimalsY: 9, programY: CLASSIC_TOKEN_PROGRAM });
  assert.equal(pool.nativeSolSide, 'Y'); assert.equal(sideForAsset('SOL', pool), 'Y');
  assert.throws(() => sideForAsset('USDC', pool));
  assert.throws(() => custom({ tokenY: NATIVE_SOL_MINT, decimalsY: 6 }));
  assert.throws(() => custom({ programX: address() }));
  assert.throws(() => custom({ decimalsX: 19 }));
  assert.throws(() => custom({ symbolX: 'bad\nname' }));
  const environment = { BOT_ENV_FILE: 'nonexistent-custom-pool-test.env', BOT_POOL_ADDRESS: pool.address,
    BOT_TOKEN_X_MINT: pool.tokenX, BOT_TOKEN_Y_MINT: pool.tokenY,
    BOT_TOKEN_X_DECIMALS: '8', BOT_TOKEN_Y_DECIMALS: '9', BOT_TOKEN_X_PROGRAM: CLASSIC_TOKEN_PROGRAM,
    BOT_TOKEN_Y_PROGRAM: CLASSIC_TOKEN_PROGRAM };
  assert.equal(readBotConfig(environment).pool.nativeSolSide, 'Y');
  assert.throws(() => readBotConfig({ ...environment, BOT_TOKEN_X_MINT: '' }));
  assert.throws(() => readBotConfig({ ...environment, BOT_START_ASSET: 'USDC' }));
});

test('USDC on either side produces mint-bound USD quotes without assuming token decimals', async () => {
  const yUsd = custom({ tokenY: USDC_MINT, decimalsY: 6, programY: CLASSIC_TOKEN_PROGRAM });
  const valuation = await getUsdValuation({ pool: yUsd, activePriceQ64Raw: 2n * Q64 });
  assert.equal(quoteTokenFeesUsdMicro({ feeXRaw: 3n, feeYRaw: 4n, valuation }), 10n);
  assertUsdValuation(valuation, { pool: yUsd, activePriceQ64Raw: 2n * Q64 });
  const xUsd = custom({ tokenX: USDC_MINT, decimalsX: 6 });
  const inverse = await getUsdValuation({ pool: xUsd, activePriceQ64Raw: 2n * Q64 });
  assert.equal(quoteTokenFeesUsdMicro({ feeXRaw: 3n, feeYRaw: 4n, valuation: inverse }), 5n);
});

test('SOL on Y and X use a verified reference with correct raw-unit cross rates', async () => {
  const reader = async () => 3n * Q64;
  const solY = custom({ tokenY: NATIVE_SOL_MINT, decimalsY: 9, programY: CLASSIC_TOKEN_PROGRAM });
  const yVal = await getUsdValuation({ pool: solY, activePriceQ64Raw: 2n * Q64, referencePriceReader: reader });
  assert.equal(quoteTokenFeesUsdMicro({ feeXRaw: 2n, feeYRaw: 4n, valuation: yVal }), 24n);
  const solX = custom({ tokenX: NATIVE_SOL_MINT, decimalsX: 9 });
  const xVal = await getUsdValuation({ pool: solX, activePriceQ64Raw: 2n * Q64, referencePriceReader: reader });
  assert.equal(quoteTokenFeesUsdMicro({ feeXRaw: 2n, feeYRaw: 4n, valuation: xVal }), 12n);
});

test('the real SDK decoder reads a public SOL/USDC account fixture and caches its reference', async () => {
  // Public mainnet pool bytes, captured read-only. This test never requests a wallet key or network.
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/sol-usdc-reference-account.json', import.meta.url), 'utf8'));
  let reads = 0;
  const account = { owner: new PublicKey(fixture.owner), data: Buffer.from(fixture.dataBase64, 'base64') };
  const connection = { getAccountInfo: async (key, commitment) => {
    reads++; assert.equal(key.toBase58(), DEFAULT_POOL.address); assert.equal(commitment, 'confirmed');
    return account;
  } };
  const pool = custom({ tokenX: NATIVE_SOL_MINT, decimalsX: 9 });
  const now = Date.now();
  const valuation = await getUsdValuation({ connection, pool, activePriceQ64Raw: Q64, now });
  assert.equal(valuation.available, true);
  assert.match(valuation.source, /Confirmed SOL\/USDC/);
  assert.ok(quoteTokenFeesUsdMicro({ feeXRaw: 1000000000n, feeYRaw: 0n, valuation }) > 0n);
  assert.equal((await getUsdValuation({ connection, pool, activePriceQ64Raw: Q64, now: now + 1000 })).available, true);
  assert.equal(reads, 1);
  account.owner = PublicKey.default;
  assert.equal((await getUsdValuation({ connection, pool, activePriceQ64Raw: Q64, now: now + 6000 })).available, false);
  assert.equal(reads, 2);
});

test('unpriced pairs and unavailable references disable claims without inventing a USD value', async () => {
  const unknown = await getUsdValuation({ pool: custom(), activePriceQ64Raw: Q64 });
  assert.equal(unknown.available, false);
  assert.throws(() => quoteTokenFeesUsdMicro({ feeXRaw: 999n, feeYRaw: 999n, valuation: unknown }));
  const unavailable = await getUsdValuation({ pool: custom({ tokenX: NATIVE_SOL_MINT, decimalsX: 9 }), activePriceQ64Raw: Q64,
    referencePriceReader: async () => { throw new Error('No oracle.'); } });
  assert.equal(unavailable.available, false);
});

test('claim threshold remains strictly greater than $10, including sub-micro-unit excess', async () => {
  const valuation = await getUsdValuation({ pool: DEFAULT_POOL, activePriceQ64Raw: Q64 / 10n });
  assert.equal(shouldClaimTokenFees({ feeXRaw: 0n, feeYRaw: 10000000n, valuation }), false);
  assert.equal(shouldClaimTokenFees({ feeXRaw: 1n, feeYRaw: 10000000n, valuation }), true);
  assert.equal(quoteTokenFeesUsdMicro({ feeXRaw: 1n, feeYRaw: 10000000n, valuation }), 10000000n);
});

test('stale quotes, another pool, or another active price cannot authorize claims', async () => {
  const valuation = await getUsdValuation({ pool: DEFAULT_POOL, activePriceQ64Raw: Q64 });
  assert.throws(() => assertUsdValuation({ ...valuation, asOfMs: Date.now() - 31000 }));
  assert.throws(() => assertUsdValuation(valuation, { pool: custom() }));
  assert.throws(() => assertUsdValuation(valuation, { pool: DEFAULT_POOL, activePriceQ64Raw: 2n * Q64 }));
  assert.throws(() => shouldClaimTokenFees({ feeXRaw: -1n, feeYRaw: 0n, valuation }));
});

test('only actual SOL fees count toward the threshold on either token side, including fractional excess', async () => {
  for (const nativeSide of ['X', 'Y']) {
    const pool = custom({ [`token${nativeSide}`]: NATIVE_SOL_MINT, [`decimals${nativeSide}`]: 9,
      [`program${nativeSide}`]: CLASSIC_TOKEN_PROGRAM });
    const valuation = await getUsdValuation({ pool, activePriceQ64Raw: 2n * Q64,
      referencePriceReader: async () => Q64 / 8n });
    const fees = native => ({ pool, feeXRaw: nativeSide === 'X' ? native : 10n ** 15n,
      feeYRaw: nativeSide === 'Y' ? native : 10n ** 15n, valuation });
    assert.equal(shouldClaimNativeSolFees(fees(79_999_999n)), false, 'large other-token fees cannot trigger');
    assert.equal(shouldClaimNativeSolFees(fees(80_000_000n)), false, 'exactly $10 SOL does not trigger');
    assert.equal(quoteNativeSolFeesUsdMicro(fees(80_000_000n)), 10_000_000n);
    assert.equal(shouldClaimNativeSolFees(fees(80_000_001n)), true, 'a fractional USD micro-unit above $10 triggers');
    assert.equal(quoteNativeSolFeesUsdMicro(fees(80_000_001n)), 10_000_000n, 'display rounding does not weaken strict trigger');
  }
});

test('unrelated tokens labelled SOL cannot trigger and no-SOL pairs have a zero SOL fee quote', async () => {
  const pool = custom({ symbolX: 'SOL', symbolY: 'USDC' });
  const input = { pool, feeXRaw: 10n ** 18n, feeYRaw: 10n ** 18n, valuation: { available: false } };
  assert.equal(quoteNativeSolFeesUsdMicro(input), 0n);
  assert.equal(shouldClaimNativeSolFees(input), false);
});

test('SOL fee trigger rejects stale, mismatched, unavailable or invalid fee proofs', async () => {
  const valuation = await getUsdValuation({ pool: DEFAULT_POOL, activePriceQ64Raw: Q64 / 8n });
  const input = { pool: DEFAULT_POOL, feeXRaw: 100_000_000n, feeYRaw: 10n ** 15n, valuation };
  assert.throws(() => shouldClaimNativeSolFees({ ...input, valuation: { ...valuation, asOfMs: Date.now() - 31_000 } }));
  assert.throws(() => shouldClaimNativeSolFees({ ...input, valuation: { ...valuation, poolAddress: address() } }));
  assert.throws(() => shouldClaimNativeSolFees({ ...input, valuation: { available: false } }));
  assert.throws(() => shouldClaimNativeSolFees({ ...input, feeYRaw: -1n }));
  assert.throws(() => shouldClaimNativeSolFees({ ...input, thresholdUsdMicro: -1n }));
});
