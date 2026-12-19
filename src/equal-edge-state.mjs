import { createRequire } from 'node:module';
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import { assertPositionAccount, inspectMintAccount, DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), DLMM = sdk.default ?? sdk, BN = require('bn.js');
const key = value => value instanceof PublicKey ? value : new PublicKey(value), bn = value => new BN(String(value));
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const wait = message => Object.assign(new Error(message), { code: 'EQUAL_WAIT' });

export function equalAccount(map, address, optional = false) {
  const name = text(address), present = map instanceof Map ? map.has(name) : Object.hasOwn(map ?? {}, name);
  const account = map instanceof Map ? map.get(name) : map?.[name];
  if (!present || account === undefined || (!optional && account === null)) throw new Error('The actual equal-mode account snapshot is incomplete.');
  if (account === null) return null;
  let data = account.data;
  if (Array.isArray(data) && data[1] === 'base64' && typeof data[0] === 'string') data = Buffer.from(data[0], 'base64');
  if (!Buffer.isBuffer(data)) throw new Error('The actual equal-mode account data is invalid.');
  return { ...account, owner: key(account.owner), data };
}

export function equalStateAddresses({ pool, descriptor, owner, current, target }) {
  const bins = [[current.allocatedMinBinId, current.allocatedMaxBinId], [target.minBinId, target.maxBinId],
    [pool.lbPair.activeId - 70, pool.lbPair.activeId + 70]].flatMap(([minimum, maximum]) =>
    sdk.getBinArrayAccountMetasCoverage(bn(minimum), bn(maximum), pool.pubkey, pool.program.programId).map(item => item.pubkey));
  const atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(key(descriptor[`token${side}`]), key(owner), false, key(descriptor[`program${side}`])));
  const addresses = [pool.pubkey, SYSVAR_CLOCK_PUBKEY, key(descriptor.tokenX), key(descriptor.tokenY),
    pool.lbPair.reserveX, pool.lbPair.reserveY, sdk.deriveBinArrayBitmapExtension(pool.pubkey, pool.program.programId)[0], ...atas, ...bins];
  const unique = [...new Map(addresses.map(address => [text(address), text(address)])).values()];
  if (unique.length > 16) throw wait('Historical liquidity coverage is too large for one verified equal-value simulation.');
  return unique;
}

/** Every decoded value comes from the actual returned SVM accounts. */
export async function decodeEqualState({ accounts, pool, descriptor, owner, current, expectedActiveBin, emptyPosition = false }) {
  const program = pool.program, ownerKey = key(owner);
  const poolAccount = equalAccount(accounts, pool.pubkey);
  if (text(program.programId) !== DLMM_PROGRAM_ADDRESS || text(pool.pubkey) !== descriptor.address || text(poolAccount.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Equal-mode pool identity differs.');
  const state = sdk.decodeAccount(program, 'lbPair', poolAccount.data);
  if (text(state.tokenXMint) !== descriptor.tokenX || text(state.tokenYMint) !== descriptor.tokenY ||
      text(state.reserveX) !== text(pool.lbPair.reserveX) || text(state.reserveY) !== text(pool.lbPair.reserveY) ||
      !Number.isSafeInteger(state.activeId) || !Number.isSafeInteger(state.binStep) || state.binStep <= 0 || state.status === sdk.PairStatus.Disabled) throw new Error('Equal-mode simulated price or pool metadata differs.');
  if (expectedActiveBin !== undefined && state.activeId !== expectedActiveBin) throw Object.assign(new Error('The active bin changed before the equal-value quote.'), { code: 'STALE_PLAN' });
  const clockAccount = equalAccount(accounts, SYSVAR_CLOCK_PUBKEY);
  if (text(clockAccount.owner) !== 'Sysvar1111111111111111111111111111111111111' || clockAccount.data.length !== sdk.ClockLayout.span) throw new Error('Equal-mode Clock account is invalid.');
  const clock = sdk.ClockLayout.decode(clockAccount.data);
  if (clock.slot.isNeg() || clock.epoch.isNeg() || clock.unixTimestamp.isNeg()) throw new Error('Equal-mode Clock is invalid.');
  const positionAccount = equalAccount(accounts, current.address);
  const wrapped = assertPositionAccount(program, current.address, positionAccount, descriptor.address, ownerKey);
  const lower = wrapped.lowerBinId().toNumber(), upper = wrapped.upperBinId().toNumber();
  if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower || upper - lower + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) throw new Error('Equal-mode position allocation is unsupported.');
  if (emptyPosition && wrapped.liquidityShares().some(share => !share.isZero())) throw new Error('Equal-mode withdrawal did not remove the selected principal.');
  const tokens = {}, atas = {}, mintAccounts = {};
  for (const side of ['X', 'Y']) {
    const mintAccount = equalAccount(accounts, descriptor[`token${side}`]); mintAccounts[side] = mintAccount;
    const metadata = inspectMintAccount(descriptor[`token${side}`], mintAccount);
    if (metadata.program !== descriptor[`program${side}`] || metadata.decimals !== descriptor[`decimals${side}`]) throw new Error('Equal-mode mint metadata changed.');
    const reserve = unpackAccount(key(state[`reserve${side}`]), equalAccount(accounts, state[`reserve${side}`]), key(metadata.program));
    if (text(reserve.mint) !== descriptor[`token${side}`] || !reserve.owner.equals(pool.pubkey)) throw new Error('Equal-mode reserve belongs to another mint or pool authority.');
    assertPublicTokenAccountExtensions(reserve);
    tokens[side] = { publicKey: key(descriptor[`token${side}`]), reserve: key(state[`reserve${side}`]), owner: key(metadata.program),
      mint: metadata.mint, amount: reserve.amount, transferHookAccountMetas: [] };
    const address = getAssociatedTokenAddressSync(key(descriptor[`token${side}`]), ownerKey, false, key(metadata.program));
    const raw = equalAccount(accounts, address, true);
    const closedNative = side === descriptor.nativeSolSide && raw?.owner.equals(SystemProgram.programId) && raw.lamports === 0 &&
      raw.data.length === 0 && raw.executable === false;
    if (raw === null || closedNative) atas[side] = { address, account: null, amount: 0n };
    else {
      const account = unpackAccount(address, raw, key(metadata.program));
      if (!account.owner.equals(ownerKey) || text(account.mint) !== descriptor[`token${side}`]) throw new Error('Equal-mode receiving account identity differs.');
      assertPublicTokenAccountExtensions(account); atas[side] = { address, account, amount: account.amount };
    }
  }
  const binMap = new Map(), binArrays = [];
  const entries = accounts instanceof Map ? [...accounts] : Object.entries(accounts);
  const discriminator = Buffer.from(sdk.getAccountDiscriminator('binArray'));
  for (const [address] of entries) {
    const raw = equalAccount(accounts, address, true);
    if (!raw || !raw.data.subarray(0, 8).equals(discriminator)) continue;
    if (text(raw.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Equal-mode bin array has another owner.');
    const account = sdk.decodeAccount(program, 'binArray', raw.data);
    if (text(account.lbPair) !== descriptor.address) throw new Error('Equal-mode bin array belongs to another pool.');
    binMap.set(address, account); binArrays.push({ publicKey: key(address), account });
  }
  const index = sdk.binIdToBinArrayIndex(bn(state.activeId)), arrayKey = sdk.deriveBinArray(pool.pubkey, index, program.programId)[0];
  const activeArray = binMap.get(text(arrayKey));
  if (!activeArray) throw wait('Actual active-bin liquidity is unavailable for an equal-value quote.');
  const [arrayLower] = sdk.getBinArrayLowerUpperBinId(index), activeBin = activeArray.bins[state.activeId - arrayLower.toNumber()];
  const bitmapKey = sdk.deriveBinArrayBitmapExtension(pool.pubkey, program.programId)[0], bitmapRaw = equalAccount(accounts, bitmapKey, true);
  let bitmap = null;
  if (bitmapRaw) {
    if (text(bitmapRaw.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Equal-mode bitmap owner differs.');
    const account = sdk.decodeAccount(program, 'binArrayBitmapExtension', bitmapRaw.data);
    if (text(account.lbPair) !== descriptor.address) throw new Error('Equal-mode bitmap belongs to another pool.');
    bitmap = { publicKey: bitmapKey, account };
  }
  const positionData = await DLMM.processPosition(program, state, clock, wrapped, tokens.X.mint, tokens.Y.mint,
    pool.rewards?.[0]?.mint ?? null, pool.rewards?.[1]?.mint ?? null, binMap);
  if (!positionData || text(positionData.owner) !== text(ownerKey)) throw new Error('Equal-mode simulated principal belongs to another owner.');
  const clone = Object.assign(Object.create(Object.getPrototypeOf(pool)), pool,
    { lbPair: state, clock, tokenX: tokens.X, tokenY: tokens.Y, binArrayBitmapExtension: bitmap });
  return { pool: clone, state, clock, wrapped, positionData, binMap, binArrays, activeBin, tokens, atas, mintAccounts };
}
