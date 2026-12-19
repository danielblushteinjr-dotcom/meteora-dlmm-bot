import { createRequire } from 'node:module';
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram } from '@solana/web3.js';
import { unpackAccount, unpackMint, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { inspectMintAccount, DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';
import { requiredPositionBinArrayKeys } from './position-bin-coverage.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm');
const DLMM = sdk.default ?? sdk, BN = require('bn.js');
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const key = value => value instanceof PublicKey ? value : new PublicKey(value);
const zero = PublicKey.default.toBase58();
const equalSources = new WeakMap();
const staleSource = message => Object.assign(new Error(message), { code: 'STALE_PLAN', replanReason: 'position_source_changed_before_planning' });
const copyAccounts = accounts => Object.fromEntries([...accounts].map(([address, account]) =>
  [address, account === null ? null : { ...account, data: Buffer.from(account.data) }]));

/** Only snapshots produced by this verified reader can be reused by the builder. */
export function getTrackedEqualSource(sdkPosition, { owner, poolAddress, positionAddress }) {
  const source = equalSources.get(sdkPosition);
  if (!source) return null;
  if (source.owner !== text(owner) || source.poolAddress !== poolAddress || source.positionAddress !== text(positionAddress) ||
      Date.now() < source.fetchedAtMs || Date.now() - source.fetchedAtMs > 10000) {
    throw staleSource('The coherent equal-value source expired or its selection changed. Refresh and replan.');
  }
  return { ...source, accounts: copyAccounts(new Map(Object.entries(source.accounts))) };
}

/** One fresh identity/state batch plus one bin-array batch. No cross-refresh cache. */
export async function refreshTrackedSnapshot({ connection, pool, descriptor, owner, positionAddress, includeEqualSource = false,
  decodeAccount = sdk.decodeAccount, wrapPosition = sdk.wrapPosition,
  processPosition = (...args) => DLMM.processPosition(...args), clockDecoder = data => sdk.ClockLayout.decode(data) }) {
  const ownerKey = key(owner), positionKey = key(positionAddress), program = pool.program;
  if (text(pool.pubkey) !== descriptor.address || text(program?.programId) !== DLMM_PROGRAM_ADDRESS) {
    throw new Error('Tracked snapshot pool/program identity does not match the selection.');
  }
  const oldState = pool.lbPair;
  if (!oldState || text(oldState.tokenXMint) !== descriptor.tokenX || text(oldState.tokenYMint) !== descriptor.tokenY) {
    throw new Error('Tracked snapshot used different pool token identities.');
  }
  const bitmapKey = sdk.deriveBinArrayBitmapExtension(key(descriptor.address), program.programId)[0];
  const cache = new Map();
  let slot = null, coherentFetchedAtMs = null;
  async function fetchAccounts(values) {
    const keys = [...new Map(values.map(value => [text(value), key(value)])).values()]
      .filter(value => !cache.has(value.toBase58()));
    for (let index = 0; index < keys.length; index += 100) {
      const batch = keys.slice(index, index + 100);
      let accounts;
      if (typeof connection.getMultipleAccountsInfoAndContext === 'function') {
        const response = await connection.getMultipleAccountsInfoAndContext(batch,
          { commitment: 'confirmed', ...(slot === null ? {} : { minContextSlot: slot }) });
        if (!Number.isSafeInteger(response?.context?.slot) || response.context.slot < 0 ||
            (slot !== null && response.context.slot < slot)) throw new Error('Tracked snapshot received an invalid or older RPC context.');
        slot = response.context.slot;
        accounts = response.value;
      } else accounts = await connection.getMultipleAccountsInfo(batch, 'confirmed');
      if (!Array.isArray(accounts) || accounts.length !== batch.length || Array.from(accounts).some(value => value === undefined)) {
        throw new Error('Tracked snapshot received an incomplete account batch.');
      }
      accounts.forEach((account, offset) => cache.set(batch[offset].toBase58(), account));
    }
  }
  const rewardKeys = state => {
    if (!Array.isArray(state.rewardInfos) || state.rewardInfos.length !== 2) throw new Error('Pool reward identities could not be validated.');
    return state.rewardInfos.flatMap(reward => text(reward.mint) === zero ? [] : [reward.mint, reward.vault]);
  };
  await fetchAccounts([pool.pubkey, bitmapKey, oldState.reserveX, oldState.reserveY,
    descriptor.tokenX, descriptor.tokenY, positionKey, SYSVAR_CLOCK_PUBKEY, ...rewardKeys(oldState)]);
  // Derive addresses from a preliminary read, then refresh EVERY source account
  // together. Normalization, strategy authorization and transaction planning use
  // that one bank instead of comparing quantities from different moments.
  if (includeEqualSource && cache.get(positionKey.toBase58()) !== null) {
    if (typeof connection.getMultipleAccountsInfoAndContext !== 'function') throw new Error('A coherent equal-value source requires RPC context.');
    const preliminaryPool = cache.get(text(pool.pubkey)), preliminaryPosition = cache.get(positionKey.toBase58());
    if (!preliminaryPool || !preliminaryPosition || text(preliminaryPool.owner) !== DLMM_PROGRAM_ADDRESS ||
        text(preliminaryPosition.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('The preliminary equal-value source identity is invalid.');
    const preliminaryState = decodeAccount(program, 'lbPair', preliminaryPool.data);
    const preliminaryWrapped = wrapPosition(program, positionKey, preliminaryPosition);
    const lower = preliminaryWrapped.lowerBinId().toNumber(), upper = preliminaryWrapped.upperBinId().toNumber();
    if (text(preliminaryWrapped.owner()) !== text(ownerKey) || text(preliminaryWrapped.lbPair()) !== descriptor.address ||
        !Number.isSafeInteger(preliminaryState.activeId) || !Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) ||
        upper < lower || upper - lower + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) throw new Error('The preliminary equal-value position coverage is invalid.');
    const bins = [[lower - 1, upper + 1], [preliminaryState.activeId - 70, preliminaryState.activeId + 70]].flatMap(([min, max]) =>
      sdk.getBinArrayAccountMetasCoverage(new BN(min), new BN(max), pool.pubkey, program.programId).map(meta => meta.pubkey));
    const atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(key(descriptor[`token${side}`]), ownerKey, false,
      key(descriptor[`program${side}`])));
    const complete = [...cache.keys(), ...requiredPositionBinArrayKeys(preliminaryWrapped, program.programId), ...bins,
      ...rewardKeys(preliminaryState), ownerKey, ...atas];
    if (new Set(complete.map(text)).size > 100) throw staleSource('The coherent equal-value source needs unsupported account coverage.');
    cache.clear();
    await fetchAccounts(complete);
    coherentFetchedAtMs = Date.now();
  }
  const owned = (address, label) => {
    const account = cache.get(text(address));
    if (!account || text(account.owner) !== DLMM_PROGRAM_ADDRESS || !Buffer.isBuffer(account.data)) {
      throw new Error(`The tracked ${label} account is missing or has another program owner.`);
    }
    return account;
  };
  const state = decodeAccount(program, 'lbPair', owned(pool.pubkey, 'pool').data);
  if (text(state.tokenXMint) !== descriptor.tokenX || text(state.tokenYMint) !== descriptor.tokenY ||
      text(state.reserveX) !== text(oldState.reserveX) || text(state.reserveY) !== text(oldState.reserveY) ||
      !Number.isSafeInteger(state.activeId) || !Number.isSafeInteger(state.binStep) || state.binStep <= 0) {
    throw new Error('Fresh pool identities or price metadata differ from the selected pool.');
  }
  if (state.status === sdk.PairStatus.Disabled) throw new Error('The selected Meteora DLMM pool is disabled.');
  const verifiedMints = {};
  for (const side of ['X', 'Y']) {
    const metadata = inspectMintAccount(descriptor[`token${side}`], cache.get(descriptor[`token${side}`]));
    if (metadata.program !== descriptor[`program${side}`] || metadata.decimals !== descriptor[`decimals${side}`]) {
      throw new Error('Live token metadata differs from the selected pool descriptor.');
    }
    verifiedMints[side] = metadata.mint;
  }
  const clockAccount = cache.get(SYSVAR_CLOCK_PUBKEY.toBase58());
  if (!clockAccount || !Buffer.isBuffer(clockAccount.data)) throw new Error('The tracked snapshot requires a fresh confirmed Clock.');
  const clock = clockDecoder(clockAccount.data);
  if (!clock?.slot || !clock?.epoch || !clock?.unixTimestamp || clock.slot.isNeg() || clock.epoch.isNeg()) {
    throw new Error('The tracked snapshot Clock is invalid.');
  }
  let wrapped = null, binKeys = [];
  const rawPosition = cache.get(positionKey.toBase58());
  if (rawPosition !== null) {
    owned(positionKey, 'position');
    wrapped = wrapPosition(program, positionKey, rawPosition);
    if (text(wrapped.owner()) !== ownerKey.toBase58() || text(wrapped.lbPair()) !== descriptor.address) {
      throw new Error('The selected position belongs to another pool or wallet.');
    }
    if (![zero, ownerKey.toBase58()].includes(text(wrapped.feeOwner()))) throw new Error('Position fees belong to another wallet.');
    const release = wrapped.lockReleasePoint();
    const current = state.activationType === sdk.ActivationType.Slot ? clock.slot
      : state.activationType === sdk.ActivationType.Timestamp ? clock.unixTimestamp : null;
    if (!release || release.isNeg() || (!release.isZero() && (!current || release.gt(current)))) {
      throw new Error('The selected position is locked or its withdrawal timelock could not be verified.');
    }
    const lower = wrapped.lowerBinId().toNumber(), upper = wrapped.upperBinId().toNumber();
    if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower || upper - lower + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) {
      throw new Error('Position allocation exceeds supported SDK coverage.');
    }
    binKeys = requiredPositionBinArrayKeys(wrapped, program.programId);
  }
  if (includeEqualSource && wrapped) {
    if ([...binKeys, ...rewardKeys(state)].some(address => !cache.has(text(address)))) {
      throw staleSource('The selected position allocation or rewards changed during the coherent source read.');
    }
    if (slot !== clock.slot.toNumber()) throw staleSource('The equal-value source Clock does not match its RPC bank.');
  } else await fetchAccounts([...binKeys, ...rewardKeys(state)]);
  const tokens = {};
  const tokenState = (mintAddress, reserveAddress, expectedProgram, mint, verifyPublicTransfers = true) => {
    const reserveKey = key(reserveAddress), reserveAccount = cache.get(reserveKey.toBase58());
    if (!reserveAccount) throw new Error('A tracked pool token reserve is missing.');
    const account = unpackAccount(reserveKey, reserveAccount, key(expectedProgram));
    if (account.mint.toBase58() !== text(mintAddress)) throw new Error('A tracked reserve belongs to another token mint.');
    if (verifyPublicTransfers) assertPublicTokenAccountExtensions(account);
    return { amount: account.amount, mint, publicKey: key(mintAddress), reserve: reserveKey,
      owner: key(expectedProgram), transferHookAccountMetas: [] };
  };
  for (const side of ['X', 'Y']) tokens[side] = tokenState(descriptor[`token${side}`], state[`reserve${side}`],
    descriptor[`program${side}`], verifiedMints[side]);
  const rewards = state.rewardInfos.map(reward => {
    if (text(reward.mint) === zero) return null;
    const account = cache.get(text(reward.mint));
    if (!account || ![TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()].includes(text(account.owner))) {
      throw new Error('A tracked reward mint is missing or has an unsupported token program.');
    }
    // Rewards are never transferred by this bot. Keep SDK support for their
    // metadata without applying the LP asset transfer-extension restrictions.
    const mint = unpackMint(key(reward.mint), account, account.owner);
    if (!mint.isInitialized) throw new Error('A tracked reward mint is not initialized.');
    return tokenState(reward.mint, reward.vault, account.owner, mint, false);
  });
  let bitmap = null;
  if (cache.get(bitmapKey.toBase58()) !== null) {
    const account = decodeAccount(program, 'binArrayBitmapExtension', owned(bitmapKey, 'bitmap').data);
    if (text(account.lbPair) !== descriptor.address) throw new Error('The tracked bitmap belongs to another pool.');
    bitmap = { account, publicKey: bitmapKey };
  }
  const binMap = new Map();
  for (const address of binKeys) {
    const bin = decodeAccount(program, 'binArray', owned(address, 'bin-array').data);
    if (text(bin.lbPair) !== descriptor.address) throw new Error('A position bin array belongs to another pool.');
    binMap.set(text(address), bin);
  }
  let sdkPosition = null;
  if (wrapped) {
    const positionData = await processPosition(program, state, clock, wrapped, verifiedMints.X, verifiedMints.Y,
      rewards[0]?.mint ?? null, rewards[1]?.mint ?? null, binMap);
    if (!positionData || text(positionData.owner) !== ownerKey.toBase58()) throw new Error('SDK position totals do not match the verified owner.');
    sdkPosition = { publicKey: positionKey, positionData, version: wrapped.version() };
  }
  let edgeSourceBalances;
  if (includeEqualSource && sdkPosition) {
    const native = cache.get(ownerKey.toBase58());
    if (!native || text(native.owner) !== SystemProgram.programId.toBase58() || native.executable !== false ||
        !Buffer.isBuffer(native.data) || native.data.length !== 0 || !Number.isSafeInteger(native.lamports) || native.lamports < 0) {
      throw new Error('The coherent equal-value source wallet is invalid.');
    }
    const balances = {};
    for (const side of ['X', 'Y']) {
      const programKey = key(descriptor[`program${side}`]), mintKey = key(descriptor[`token${side}`]);
      const address = getAssociatedTokenAddressSync(mintKey, ownerKey, false, programKey);
      const account = cache.get(address.toBase58());
      if (account === null) balances[side] = 0n;
      else {
        const parsed = unpackAccount(address, account, programKey);
        if (!parsed.owner.equals(ownerKey) || !parsed.mint.equals(mintKey)) throw new Error('The coherent source token account identity differs.');
        assertPublicTokenAccountExtensions(parsed); balances[side] = parsed.amount;
      }
    }
    edgeSourceBalances = Object.freeze({ owner: text(ownerKey), poolAddress: descriptor.address,
      positionAddress: text(positionKey), nativeLamports: BigInt(native.lamports), xRaw: balances.X, yRaw: balances.Y });
    equalSources.set(sdkPosition, { owner: text(ownerKey), poolAddress: descriptor.address, positionAddress: text(positionKey),
      slot, fetchedAtMs: coherentFetchedAtMs, accounts: copyAccounts(cache) });
  }
  Object.assign(pool, { lbPair: state, clock, tokenX: tokens.X, tokenY: tokens.Y, rewards, binArrayBitmapExtension: bitmap });
  return { sdkPosition, verifiedMints, slot, ...(edgeSourceBalances ? { edgeSourceBalances } : {}) };
}
