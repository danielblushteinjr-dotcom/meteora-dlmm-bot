import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { discoverWalletPositions } from '../src/wallet-positions.mjs';
import { DLMM_PROGRAM_ADDRESS, inspectPool } from '../src/pool-inspection.mjs';
import { NATIVE_SOL_MINT, USDC_MINT } from '../src/pool-config.mjs';
import { getUsdValuation } from '../src/usd-pricing.mjs';

const require = createRequire(import.meta.url);
const sdk = require('@meteora-ag/dlmm');
const BN = require('bn.js');
const { MINT_SIZE, MintLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ExtensionType,
  TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE } = require('@solana/spl-token');
const key = () => Keypair.generate().publicKey;
const programId = new PublicKey(DLMM_PROGRAM_ADDRESS);

function mintAccount({ decimals = 6, unsupported = false, transferFee = false } = {}) {
  const base = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000n,
    decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, base);
  let data = base;
  if (unsupported) {
    data = Buffer.alloc(234); base.copy(data); data[165] = 1;
    data.writeUInt16LE(ExtensionType.TransferHook, 166);
    data.writeUInt16LE(64, 168);
    key().toBuffer().copy(data, 170 + 32);
  }
  if (transferFee) {
    data = Buffer.alloc(170 + TRANSFER_FEE_CONFIG_SIZE); base.copy(data); data[165] = 1;
    data.writeUInt16LE(ExtensionType.TransferFeeConfig, 166);
    data.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 168);
    const fee = { epoch: 1n, maximumFee: 1000000000000000n, transferFeeBasisPoints: 100 };
    TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default,
      withdrawWithheldAuthority: PublicKey.default, withheldAmount: 0n,
      olderTransferFee: fee, newerTransferFee: fee }, data.subarray(170));
  }
  return { data, owner: unsupported || transferFee ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID };
}

function fixture() {
  const owner = key();
  const config = { ownerPublicKey: owner.toBase58(), rpcHttpUrl: 'https://rpc.invalid/?api-key=synthetic-do-not-output' };
  const values = new Map(); const decoded = new Map(); const wrappers = new Map();
  const mintA = key(), mintB = key(), sharedMint = key(), feeMint = key();
  values.set(mintA.toBase58(), mintAccount()); values.set(mintB.toBase58(), mintAccount({ decimals: 9 }));
  values.set(sharedMint.toBase58(), mintAccount()); values.set(feeMint.toBase58(), mintAccount({ unsupported: true }));
  const clockKey = 'clock'; values.set(SYSVAR_CLOCK_PUBKEY.toBase58(), { data: Buffer.from(clockKey) });
  const pools = [];
  function addPool(x, y, status = sdk.PairStatus.Enabled) {
    const address = key(), bin = sdk.deriveBinArray(address, new BN(0), programId)[0];
    const state = { tokenXMint: x, tokenYMint: y, activationType: sdk.ActivationType.Slot, status, activeId: 0, binStep: 10 };
    values.set(address.toBase58(), { owner: programId, data: Buffer.from(address.toBase58()) });
    values.set(bin.toBase58(), { owner: programId, data: Buffer.from(bin.toBase58()) });
    decoded.set(address.toBase58(), state); decoded.set(bin.toBase58(), { lbPair: address });
    const pool = { address, bin, state }; pools.push(pool); return pool;
  }
  const poolA = addPool(mintA, sharedMint), poolB = addPool(sharedMint, mintB), poolUnsupported = addPool(feeMint, sharedMint);
  const accounts = [];
  function addPosition(pool, { funded = [0, 1], release = 0, feeOwner = PublicKey.default, upper = 39 } = {}) {
    const address = key(); const data = Buffer.alloc(72);
    Buffer.from(sdk.getAccountDiscriminator('positionV2')).copy(data); pool.address.toBuffer().copy(data, 8); owner.toBuffer().copy(data, 40);
    const account = { owner: programId, data }; accounts.push({ pubkey: address, account });
    const wrapper = { owner: () => owner, lbPair: () => pool.address, lowerBinId: () => new BN(0), upperBinId: () => new BN(upper),
      liquidityShares: () => Array.from({ length: upper + 1 }, (_, index) => new BN(funded.includes(index) ? 100 : 0)),
      feeOwner: () => feeOwner, lockReleasePoint: () => new BN(release), getBinArrayKeysCoverage: () => [pool.bin],
      address: () => address, testFunded: funded };
    wrappers.set(address.toBase58(), wrapper); return { address, wrapper, account };
  }
  const normal = addPosition(poolA, { funded: Array.from({ length: 40 }, (_, i) => i) });
  const empty = addPosition(poolA, { funded: [] });
  const locked = addPosition(poolB, { release: 201 });
  const unsupported = addPosition(poolUnsupported);
  const otherFees = addPosition(poolA, { feeOwner: key() });
  const calls = { scans: 0, batches: [], inspections: [], processes: 0, nativeReads: 0 };
  const connection = {
    getBalance: async (selectedOwner, commitment) => { calls.nativeReads++; assert.equal(selectedOwner.toBase58(), owner.toBase58());
      assert.equal(commitment, 'confirmed'); return 345857509; },
    getMultipleAccountsInfo: async keys => { calls.batches.push(keys.map(value => value.toBase58())); return keys.map(value => values.get(value.toBase58()) ?? null); },
    sendRawTransaction: () => { throw new Error('Trading is forbidden in discovery.'); },
    sendTransaction: () => { throw new Error('Trading is forbidden in discovery.'); },
  };
  const program = { programId, coder: { accounts: { decode: (_name, bytes) => decoded.get(bytes.toString()) } } };
  const options = { config, connection, programClient: program,
    scanPositions: async request => { calls.scans++; assert.equal(request.owner.toBase58(), owner.toBase58());
      assert.deepEqual(request.filters, [sdk.positionV2Filter(), sdk.positionOwnerFilter(owner)]); return accounts; },
    wrapPosition: (_program, address) => wrappers.get(address.toBase58()),
    clockDecoder: () => ({ slot: new BN(200), unixTimestamp: new BN(1000), epoch: new BN(1) }),
    inspectPoolFn: async (...args) => { calls.inspections.push(String(args[1])); return inspectPool(...args); },
    processPosition: async (_program, _pool, _clock, wrapper) => { calls.processes++;
      return { owner, totalXAmount: wrapper.testFunded.length ? '1234' : '0', totalYAmount: '0', feeX: new BN(5), feeY: new BN(6), ...wrapper.testTotals }; },
  };
  return { options, owner, accounts, values, decoded, pools, calls, normal, empty, locked, unsupported, otherFees, poolA, poolB,
    mintA, mintB, sharedMint, addPool, addPosition };
}

test('wallet-wide discovery uses one owner scan, inspects each distinct pool once, and retains disabled rows', async () => {
  const f = fixture(); const result = await discoverWalletPositions(f.options);
  assert.equal(result.owner, f.owner.toBase58()); assert.equal(result.complete, true); assert.equal(result.positions.length, 5);
  assert.equal(result.nativeLamports, '345857509'); assert.equal(f.calls.nativeReads, 1);
  assert.equal(f.calls.scans, 1); assert.equal(f.calls.inspections.length, 3); assert.equal(new Set(f.calls.inspections).size, 3);
  assert.deepEqual(f.calls.batches.map(batch => batch.length), [4, 4, 2]);
  const rows = new Map(result.positions.map(row => [row.address, row]));
  assert.equal(rows.get(f.normal.address.toBase58()).eligible, true);
  assert.equal(rows.get(f.normal.address.toBase58()).fundedBinCount, 40);
  assert.equal(rows.get(f.normal.address.toBase58()).amountXRaw, '1234');
  assert.equal(rows.get(f.empty.address.toBase58()).eligible, false); assert.match(rows.get(f.empty.address.toBase58()).reason, /no funded liquidity/);
  assert.equal(rows.get(f.locked.address.toBase58()).eligible, false); assert.match(rows.get(f.locked.address.toBase58()).reason, /timelocked/);
  assert.equal(rows.get(f.unsupported.address.toBase58()).eligible, false); assert.equal(rows.get(f.unsupported.address.toBase58()).pool, null);
  assert.match(rows.get(f.unsupported.address.toBase58()).reason, /TransferHook/);
  assert.equal(rows.get(f.otherFees.address.toBase58()).eligible, false); assert.match(rows.get(f.otherFees.address.toBase58()).reason, /another wallet/);
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(JSON.stringify(result).includes('synthetic-do-not-output'), false);
  assert.equal(JSON.stringify(result).includes('sdkPosition'), false);
});

test('a funded TransferFeeConfig position is discoverable and eligible without hiding other pools', async () => {
  const f = fixture();
  const pool = f.pools.find(item => item.address.toBase58() === f.unsupported.wrapper.lbPair().toBase58());
  f.values.set(pool.state.tokenXMint.toBase58(), mintAccount({ transferFee: true }));
  const result = await discoverWalletPositions(f.options);
  const row = result.positions.find(item => item.address === f.unsupported.address.toBase58());
  assert.equal(row.eligible, true);
  assert.equal(row.reason, null);
  assert.equal(row.hasLiquidity, true);
  assert.equal(row.pool.programX, TOKEN_2022_PROGRAM_ID.toBase58());
  assert.equal(row.amountXRaw, '1234');
  assert.equal(row.feeXRaw, '5', 'gross fee credits are preserved for internal rebalancing');
  assert.equal(result.positions.find(item => item.address === f.normal.address.toBase58()).eligible, true);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('no positions returns a complete empty result without metadata RPC reads', async () => {
  const f = fixture(); f.options.scanPositions = async () => [];
  const result = await discoverWalletPositions(f.options);
  assert.deepEqual(result.positions, []); assert.equal(result.complete, true); assert.equal(f.calls.batches.length, 0);
  assert.equal(result.nativeLamports, '345857509'); assert.equal(f.calls.nativeReads, 1);
});

test('native balance is read fresh after account discovery and rejects unsafe RPC amounts', async () => {
  const f = fixture();
  f.options.connection.getBalance = async () => { assert.equal(f.calls.processes, 4); return 600000123; };
  assert.equal((await discoverWalletPositions(f.options)).nativeLamports, '600000123');
  for (const amount of [-1, NaN, Number.MAX_SAFE_INTEGER + 1, '600000123']) {
    const g = fixture(); g.options.scanPositions = async () => [];
    g.options.connection.getBalance = async () => amount;
    await assert.rejects(discoverWalletPositions(g.options), /unsafe native SOL balance/);
  }
});

test('raw ownership, program and discriminator checks cannot be bypassed by processed SDK totals', async () => {
  const f = fixture(); f.normal.account.owner = key();
  await assert.rejects(discoverWalletPositions(f.options), /another program owner/);
  f.normal.account.owner = programId; key().toBuffer().copy(f.normal.account.data, 40);
  await assert.rejects(discoverWalletPositions(f.options), /another wallet/);
  f.owner.toBuffer().copy(f.normal.account.data, 40); f.normal.account.data[0] ^= 1;
  await assert.rejects(discoverWalletPositions(f.options), /unrecognized position/);
});

test('a missing or invalid bin array disables its positions without hiding another supported pool', async () => {
  const f = fixture(); f.values.set(f.poolA.bin.toBase58(), null);
  const result = await discoverWalletPositions(f.options);
  const a = result.positions.find(row => row.address === f.normal.address.toBase58());
  assert.equal(a.eligible, false); assert.match(a.reason, /bin-array account is missing/);
  const b = result.positions.find(row => row.address === f.locked.address.toBase58());
  assert.equal(b.amountXRaw, '1234');
});

test('legacy SDK padding outside the position allocation does not require another bin-array account', async () => {
  const f = fixture();
  const padding = sdk.deriveBinArray(f.poolA.address, new BN(1), programId)[0];
  assert.equal(f.values.has(padding.toBase58()), false);
  f.normal.wrapper.getBinArrayKeysCoverage = () => [f.poolA.bin, padding];
  const result = await discoverWalletPositions(f.options);
  const row = result.positions.find(position => position.address === f.normal.address.toBase58());
  assert.equal(row.eligible, true);
  assert.equal(row.reason, null);
  assert.equal(row.amountXRaw, '1234');
  assert.equal(row.feeXRaw, '5'); assert.equal(row.feeYRaw, '6');
  assert.ok(!f.calls.batches.flat().includes(padding.toBase58()), 'unallocated legacy padding is not a required read');
});

test('every array intersecting the actual allocation remains required even if its shares are zero', async () => {
  const f = fixture();
  f.normal.wrapper.upperBinId = () => new BN(70);
  f.normal.wrapper.liquidityShares = () => Array.from({ length: 71 }, (_, i) => new BN(i < 40 ? 100 : 0));
  f.normal.wrapper.getBinArrayKeysCoverage = () => [f.poolA.bin];
  const required = sdk.deriveBinArray(f.poolA.address, new BN(1), programId)[0];
  const result = await discoverWalletPositions(f.options);
  const row = result.positions.find(position => position.address === f.normal.address.toBase58());
  assert.equal(row.eligible, false);
  assert.match(row.reason, /bin-array account is missing/);
  assert.ok(f.calls.batches.flat().includes(required.toBase58()), 'derive actual coverage instead of trusting incomplete legacy keys');
  assert.equal(row.amountXRaw, null);
});

test('required bin arrays with another program owner or pool are still rejected', async () => {
  for (const wrong of ['owner', 'pool']) {
    const f = fixture();
    if (wrong === 'owner') f.values.get(f.poolA.bin.toBase58()).owner = key();
    else f.decoded.set(f.poolA.bin.toBase58(), { lbPair: f.poolB.address });
    const result = await discoverWalletPositions(f.options);
    const row = result.positions.find(position => position.address === f.normal.address.toBase58());
    assert.equal(row.eligible, false);
    assert.match(row.reason, wrong === 'owner' ? /another program owner/ : /another pool/);
    assert.equal(row.amountXRaw, null);
  }
});

test('RPC failures and incomplete account batches never report a complete partial wallet scan', async () => {
  const f = fixture(); f.options.scanPositions = async () => { throw new Error('RPC_RATE_LIMITED'); };
  await assert.rejects(discoverWalletPositions(f.options), /RPC_RATE_LIMITED/);
  const g = fixture(); g.options.connection.getMultipleAccountsInfo = async () => [];
  await assert.rejects(discoverWalletPositions(g.options), /incomplete account batch/);
  const h = fixture(); h.options.scanPositions = async () => { const error = new Error(`429 at ${h.options.config.rpcHttpUrl}`);
    error.code = 'RPC_RATE_LIMITED'; error.retryAfterMs = 10000; throw error; };
  await assert.rejects(discoverWalletPositions(h.options), error => {
    assert.equal(error.code, 'RPC_RATE_LIMITED'); assert.equal(error.retryAfterMs, 10000);
    assert.equal(error.message.includes('synthetic-do-not-output'), false);
    assert.equal(error.stack.includes('synthetic-do-not-output'), false); return true;
  });
});

test('pool-disabled and timestamp locks are explained, while unrelated permission bits are not used', async () => {
  const f = fixture(); f.poolA.state.status = sdk.PairStatus.Disabled;
  f.poolB.state.activationType = sdk.ActivationType.Timestamp;
  f.locked.wrapper.lockReleasePoint = () => new BN(1000);
  const result = await discoverWalletPositions(f.options);
  const rows = new Map(result.positions.map(row => [row.address, row]));
  assert.match(rows.get(f.normal.address.toBase58()).reason, /disabled/);
  assert.equal(rows.get(f.locked.address.toBase58()).eligible, true, 'timestamp lock expires at equality');
});

test('positions in one pool have distinct exact principal values and share one price estimate', async () => {
  const f = fixture();
  const usdc = new PublicKey(USDC_MINT);
  f.values.set(usdc.toBase58(), mintAccount({ decimals: 6 }));
  const pool = f.addPool(usdc, f.mintA);
  const first = f.addPosition(pool), second = f.addPosition(pool);
  first.wrapper.testTotals = { totalXAmount: '9007199254740993000000', totalYAmount: '7', feeX: '99999999999999999999', feeY: '99999999999999999999' };
  second.wrapper.testTotals = { totalXAmount: '1000000', totalYAmount: '2500000', feeX: '9000000', feeY: '8000000' };
  const priceCalls = [];
  f.options.usdValuationReader = async input => { priceCalls.push(input.pool.address); return getUsdValuation(input); };
  const result = await discoverWalletPositions(f.options);
  const rows = [first, second].map(position => result.positions.find(row => row.address === position.address.toBase58()));
  assert.equal(rows[0].liquidityUsdMicro, '9007199254740993000007', 'BigInt precision and principal-only valuation survive JSON');
  assert.equal(rows[1].liquidityUsdMicro, '3500000');
  assert.equal(rows[0].feeXRaw, first.wrapper.testTotals.feeX);
  assert.equal(rows[1].amountYRaw, '2500000');
  assert.deepEqual(priceCalls, [pool.address.toBase58()]);
  for (const row of rows) {
    assert.equal(row.eligible, true); assert.equal(row.liquidityValuationAvailable, true);
    assert.equal(row.liquidityValuationReason, null);
    assert.match(row.liquidityValuationSource, /USDC assumed \$1/);
    assert.ok(Number.isFinite(Date.parse(row.liquidityValuedAt)));
  }
  assert.equal(rows[0].liquidityValuedAt, rows[1].liquidityValuedAt);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('SOL can be either token side while liquidity estimates honor raw token prices and decimals', async () => {
  for (const solSide of ['X', 'Y']) {
    const f = fixture(), sol = new PublicKey(NATIVE_SOL_MINT);
    f.values.set(sol.toBase58(), mintAccount({ decimals: 9 }));
    const pool = solSide === 'X' ? f.addPool(sol, f.mintA) : f.addPool(f.mintA, sol);
    pool.state.activeId = 1; pool.state.binStep = 10000;
    const position = f.addPosition(pool);
    position.wrapper.testTotals = solSide === 'X'
      ? { totalXAmount: '1000000000', totalYAmount: '4000000', feeX: '9999999999', feeY: '9999999999' }
      : { totalXAmount: '4000000', totalYAmount: '1000000000', feeX: '9999999999', feeY: '9999999999' };
    f.options.usdValuationReader = input => getUsdValuation({ ...input, referencePriceReader: async () => 1n << 64n });
    const result = await discoverWalletPositions(f.options);
    const row = result.positions.find(item => item.address === position.address.toBase58());
    assert.equal(row.eligible, true); assert.equal(row.liquidityValuationAvailable, true);
    assert.equal(row.pool.nativeSolSide, solSide);
    const economicMicro = solSide === 'X' ? 1002000000n : 1008000000n;
    const roundingDifference = BigInt(row.liquidityUsdMicro) - economicMicro;
    assert.ok(roundingDifference >= -1n && roundingDifference <= 1n, 'SDK Q64 price rounding stays within one USD micro');
    assert.match(row.liquidityValuationSource, /Confirmed SOL\/USDC reference/);
  }
});

test('unsupported USD anchors retain raw amounts and never invent a zero dollar balance', async () => {
  const f = fixture();
  f.options.usdValuationReader = () => assert.fail('Unanchored pairs must not request a USD quote.');
  const result = await discoverWalletPositions(f.options);
  const row = result.positions.find(item => item.address === f.normal.address.toBase58());
  assert.equal(row.eligible, true); assert.equal(row.amountXRaw, '1234'); assert.equal(row.amountYRaw, '0');
  assert.equal(row.liquidityUsdMicro, null); assert.equal(row.liquidityValuationAvailable, false);
  assert.equal(row.liquidityValuedAt, null); assert.equal(row.liquidityValuationSource, null);
  assert.match(row.liquidityValuationReason, /no verified USD anchor/);
});

test('a failed or mismatched valuation does not disable a verified position or reveal a private RPC endpoint', async () => {
  for (const failure of ['rpc', 'identity']) {
    const f = fixture(), usdc = new PublicKey(USDC_MINT);
    f.values.set(usdc.toBase58(), mintAccount());
    const pool = f.addPool(usdc, f.mintA), position = f.addPosition(pool);
    f.options.usdValuationReader = async input => {
      if (failure === 'rpc') throw new Error(`Pricing request failed at ${f.options.config.rpcHttpUrl}`);
      return { ...await getUsdValuation(input), poolAddress: f.poolA.address.toBase58() };
    };
    const result = await discoverWalletPositions(f.options);
    const row = result.positions.find(item => item.address === position.address.toBase58());
    assert.equal(row.eligible, true); assert.equal(row.reason, null);
    assert.equal(row.amountXRaw, '1234'); assert.equal(row.liquidityUsdMicro, null);
    assert.equal(row.liquidityValuationAvailable, false); assert.equal(row.liquidityValuedAt, null);
    assert.match(row.liquidityValuationReason, failure === 'rpc' ? /Pricing request failed/ : /another pool/);
    assert.equal(JSON.stringify(result).includes('synthetic-do-not-output'), false);
  }
});
