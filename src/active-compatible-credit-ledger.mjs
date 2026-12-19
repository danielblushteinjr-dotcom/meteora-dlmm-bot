import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { PublicKey, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, decodeCloseAccountInstruction, createSyncNativeInstruction } from '@solana/spl-token';
import { DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { normalizePoolDescriptor } from './pool-config.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { assertProtectedWalletBalances, buildPositionBalanceGuards, validatePositionBalanceGuard } from './position-balance-guards.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor'), coder = new BorshInstructionCoder(sdk.IDL);
const fail = message => { throw Object.assign(new Error(`Invalid Active compatible-credit ledger: ${message}`), { code: 'POSITION_CREDIT_LEDGER_INVALID' }); };
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const raw = value => {
  if (typeof value !== 'string' && typeof value !== 'bigint' && !BN.isBN(value)) fail('exact integer amounts are required.');
  if (!/^(0|[1-9]\d*)$/.test(String(value))) fail('amounts must be unsigned integers.');
  const result = BigInt(String(value)); if (result > (1n << 64n) - 1n) fail('amount exceeds u64.'); return result;
};
const field = (value, name) => {
  const entries = Object.entries(value ?? {}).filter(([key]) => key.replaceAll('_', '').toLowerCase() === name);
  if (entries.length !== 1) fail(`missing or ambiguous ${name}.`); return entries[0][1];
};
const same = (actual, expected) => actual?.programId?.equals(expected.programId) && Buffer.isBuffer(actual.data) && actual.data.equals(expected.data) &&
  actual.keys?.length === expected.keys.length && actual.keys.every((key, index) => key.pubkey.equals(expected.keys[index].pubkey) &&
    key.isSigner === expected.keys[index].isSigner && key.isWritable === expected.keys[index].isWritable);
const digest = source => createHash('sha256').update(JSON.stringify(source.map(ix => ({ program: text(ix.programId), data: Buffer.from(ix.data).toString('hex'),
  keys: ix.keys.map(key => [text(key.pubkey), key.isSigner === true, key.isWritable === true]) })))).digest('hex');

export function activeCompatiblePolicy(plan) {
  return plan?.activeRecycle === true && plan.strategyVersion === 8 && plan.activeFollow === true && plan.placement === 'active-range' &&
    plan.distribution === 'spot' && plan.movement === 'bin-recycle' && plan.targetPolicy === 'one-bin-step' &&
    plan.activeConversionPolicy === 'recycled-only' && plan.feeDistribution === 'spot' && isBinWidth(plan.activeWidth) &&
    plan.feeReinvestmentPolicy === 'no-swap-compatible' && plan.combinedFeeThresholdUsdMicro === '20000000' &&
    ['recycle_up', 'recycle_down', 'compound_spot', 'reinvest_spot'].includes(plan.activeAction);
}

/** Only an opposite endpoint (or separately claimed fees) may finance this update. */
export function assertActiveCompatibleCreditLedger(plan, { owner, poolAddress, positionAddress } = {}) {
  const ledger = plan?.positionCreditLedger, ownerKey = new PublicKey(owner), descriptor = normalizePoolDescriptor(plan?.pool);
  if (!activeCompatiblePolicy(plan) || plan.fundingMode !== 'wallet' || plan.kind !== 'rebalance' || plan.positionAddress !== positionAddress ||
      descriptor.address !== poolAddress || !ledger || ledger.version !== 1 || ledger.strategyVersion !== 8 || ledger.owner !== text(owner) || ledger.poolAddress !== poolAddress ||
      ledger.positionAddress !== positionAddress || !['active_recycle', 'active_spot'].includes(ledger.kind) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(plan.activeModeId ?? '') ||
      !Number.isSafeInteger(plan.activeModeRevision) || plan.activeModeRevision < 1 || !/^[0-9a-f]{64}$/.test(plan.activeModePortfolioFingerprint ?? '') ||
      ['activeEqual', 'edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction',
        'conversionPolicy', 'manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs', 'compoundOnly'].some(key => plan[key] !== undefined) ||
      plan.externalSwaps !== false || (plan.signers?.length ?? 0) !== 0) fail('the selected Active policy or position binding differs.');
  for (const key of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) if (raw(plan[key]) !== 0n) fail('spare wallet funding is forbidden.');
  if (!Array.isArray(plan.transactions) || plan.transactions.length !== 1 || !Array.isArray(plan.transactions[0]?.instructions)) fail('one atomic transaction is required.');
  const source = plan.transactions[0].instructions.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId));
  if (digest(source) !== ledger.instructionDigest) fail('the signed instructions changed.');
  const ids = plan.sourceFundedBinIds, width = plan.activeWidth, target = plan.fundedBinIds;
  if (!Array.isArray(ids) || ids.length !== width || ids.some((id, index) => !Number.isSafeInteger(id) || id !== ids[0] + index) ||
      !Number.isSafeInteger(plan.sourceActiveBin) || !Number.isSafeInteger(plan.expectedActiveBin) ||
      plan.sourceFundedMinBinId !== ids[0] || plan.sourceFundedMaxBinId !== ids.at(-1) ||
      !Number.isSafeInteger(plan.sourceAllocatedMinBinId) || !Number.isSafeInteger(plan.sourceAllocatedMaxBinId) ||
      plan.sourceAllocatedMinBinId > ids[0] || plan.sourceAllocatedMaxBinId < ids.at(-1) ||
      plan.sourceAllocatedMaxBinId - plan.sourceAllocatedMinBinId + 1 > 512 ||
      ledger.sourceMinBinId !== plan.sourceAllocatedMinBinId || ledger.sourceMaxBinId !== plan.sourceAllocatedMaxBinId ||
      !Array.isArray(target) || target.length !== width || target.some((id, index) => !Number.isSafeInteger(id) || id !== target[0] + index) ||
      plan.minBinId !== target[0] || plan.maxBinId !== target.at(-1)) fail('the exact selected source or target width differs.');
  const claim = plan.activeAction === 'compound_spot', compound = claim || plan.activeAction === 'reinvest_spot', up = plan.activeAction === 'recycle_up';
  const claimOnly = compound && ledger.deposit === null;
  const removed = compound ? null : up ? ids[0] : ids.at(-1), added = compound ? null : up ? ids.at(-1) + 1 : ids[0] - 1;
  const expected = compound ? ids : up ? [...ids.slice(1), added] : [added, ...ids.slice(0, -1)];
  if (JSON.stringify(expected) !== JSON.stringify(target) || plan.claimsFees !== claim ||
      ledger.kind !== (compound ? 'active_spot' : 'active_recycle') ||
      (!compound && (plan.outgoingBinId !== removed || plan.newBinId !== added ||
        (up ? plan.sourceActiveBin <= ids.at(-1) || plan.expectedActiveBin <= ids.at(-1)
          : plan.sourceActiveBin >= ids[0] || plan.expectedActiveBin >= ids[0]))) ||
      (compound && (plan.outgoingBinId != null || plan.newBinId != null))) {
    fail('recycling must move only the opposite endpoint one step; Spot compounding cannot move its range.');
  }
  if (JSON.stringify(plan.retainedBinIds) !== JSON.stringify(compound ? ids : ids.filter(id => id !== removed))) fail('retained principal coverage differs.');
  if (!Array.isArray(plan.retainedBinShares) || plan.retainedBinShares.length !== plan.retainedBinIds.length ||
      plan.retainedBinShares.some((item, index) => !item || Object.keys(item).length !== 2 || item.binId !== plan.retainedBinIds[index] ||
        typeof item.liquidityShareRaw !== 'string' || !/^[1-9]\d{0,38}$/.test(item.liquidityShareRaw) ||
        BigInt(item.liquidityShareRaw) > (1n << 128n) - 1n)) fail('exact retained liquidity shares are required.');
  const expectedRanges = compound ? [] : [{ minBinId: removed, maxBinId: removed }];
  if (JSON.stringify(ledger.withdrawal?.ranges) !== JSON.stringify(expectedRanges)) fail('declared principal withdrawal coverage differs.');
  const carry = { X: 0n, Y: 0n }, hasCarry = ledger.positionCarry !== undefined;
  if (!compound && hasCarry) fail('rotations must never consume deferred position credit.');
  if (hasCarry) {
    const value = ledger.positionCarry, keys = ['version', 'receiptId', 'owner', 'poolAddress', 'positionAddress', 'xRaw', 'yRaw'];
    if (!value || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)) || value.version !== 1 ||
        !/^[0-9a-f]{64}$/.test(value.receiptId ?? '') || value.owner !== text(owner) || value.poolAddress !== poolAddress || value.positionAddress !== positionAddress ||
        JSON.stringify(plan.positionCarry) !== JSON.stringify(value) || typeof plan.assertPositionCarryAuthorized !== 'function') fail('carry is not this position’s verified credit.');
    carry.X = raw(value.xRaw); carry.Y = raw(value.yRaw);
    if (carry.X + carry.Y === 0n || raw(plan.authorizedPositionCreditsXRaw) !== carry.X || raw(plan.authorizedPositionCreditsYRaw) !== carry.Y) fail('carry amounts differ.');
    let floors;
    try { floors = assertProtectedWalletBalances({ owner: ownerKey, pool: descriptor, protectedWalletBalances: plan.protectedWalletBalances }); } catch { fail('wallet floors are invalid.'); }
    const baseline = ledger.walletBaseline;
    if (!baseline || Object.keys(baseline).length !== 3 || JSON.stringify(ledger.protectedWalletBalances) !== JSON.stringify(plan.protectedWalletBalances)) fail('wallet baseline certificate differs.');
    for (const side of ['X', 'Y']) {
      const key = side === 'X' ? 'xRaw' : 'yRaw', initial = raw(baseline[key]);
      if (side === descriptor.nativeSolSide ? initial !== 0n : initial < carry[side] || floors[key] !== initial - carry[side]) fail('the unrelated token floor was weakened.');
    }
    const nativeFloor = raw(baseline.nativeLamports) - (descriptor.nativeSolSide ? carry[descriptor.nativeSolSide] : 0n) - raw(plan.transactionFeeBudgetLamports) - raw(plan.estimatedRentLamports);
    if (nativeFloor !== floors.nativeLamports) fail('the unrelated native wallet floor was weakened.');
  } else if (['positionCarry', 'authorizedPositionCreditsXRaw', 'authorizedPositionCreditsYRaw', 'protectedWalletBalances', 'assertPositionCarryAuthorized'].some(key => plan[key] !== undefined) ||
      ['walletBaseline', 'protectedWalletBalances', 'nativeCarryWrap'].some(key => ledger[key] !== undefined)) fail('carry-only fields require verified positive credit.');
  for (const side of ['X', 'Y']) {
    const principal = raw(plan[`principalWithdrawn${side}Raw`]), fees = raw(plan[`claimedFee${side}Raw`]);
    if ((compound ? principal !== 0n : fees !== 0n) || !claim && fees !== 0n || raw(plan[`grossAvailable${side}Raw`]) !== principal + fees + carry[side] ||
        raw(ledger.withdrawal[`min${side}Raw`]) > principal + fees ||
        !compound && (side === 'X' && removed < plan.sourceActiveBin || side === 'Y' && removed > plan.sourceActiveBin) && principal !== 0n) fail('retained principal or unclaimed fees entered the funding budget.');
  }
  if (claim && (raw(plan.claimedFeeXRaw) + raw(plan.claimedFeeYRaw) === 0n ||
      raw(plan.feeQuoteUsdMicro) < 20000000n)) fail('the combined newly accrued fee value must be at least $20.');
  if (compound && ledger.swap !== null) fail('fee and deferred-credit reinvestment must never swap.');
  if (!claim && claimOnly || plan.activeAction === 'reinvest_spot' && !hasCarry) fail('carry reinvestment requires verified credit and a positive deposit.');
  if (!compound && ['feeDepositBinIds', 'feeDepositedXRaw', 'feeDepositedYRaw', 'feeClaimOnly'].some(key => plan[key] !== undefined)) fail('rotation cannot include a fee deposit.');
  if (compound && (plan.allowsCompositionFee !== false || plan.feeClaimOnly !== claimOnly || !Array.isArray(plan.feeDepositBinIds) ||
      claimOnly && (plan.feeDepositBinIds.length !== 0 || raw(plan.feeDepositedXRaw) !== 0n || raw(plan.feeDepositedYRaw) !== 0n))) fail('fee deposit metadata differs from the compatible Spot action.');
  const index = value => Number.isSafeInteger(value) && value >= 0 && value < source.length;
  if (!index(ledger.withdrawal?.instructionIndex) || !claimOnly && (!index(ledger.deposit?.instructionIndex) || ledger.withdrawal.instructionIndex >= ledger.deposit.instructionIndex) ||
      ledger.swap && (!index(ledger.swap.instructionIndex) || ledger.swap.instructionIndex <= ledger.withdrawal.instructionIndex || ledger.swap.instructionIndex >= ledger.deposit.instructionIndex)) fail('credit/deposit ordering differs.');
  const atas = Object.fromEntries(['X', 'Y'].map(side => [side, getAssociatedTokenAddressSync(new PublicKey(descriptor[`token${side}`]), ownerKey, false, new PublicKey(descriptor[`program${side}`])).toBase58()]));
  const decode = ix => {
    if (text(ix.programId) !== DLMM_PROGRAM_ADDRESS) fail('an unrelated financial program was used.');
    const decoded = coder.decode(ix.data), layout = sdk.IDL.instructions.find(item => item.name.replaceAll('_', '').toLowerCase() === decoded?.name.replaceAll('_', '').toLowerCase());
    if (!decoded || !layout || ix.keys.length < layout.accounts.length || !coder.encode(decoded.name, decoded.data).equals(ix.data)) fail('the native instruction cannot be decoded canonically.');
    const accounts = Object.fromEntries(layout.accounts.map((meta, n) => [meta.name.replaceAll('_', '').toLowerCase(), text(ix.keys[n].pubkey)]));
    const coverage = new Set([[ids[0], ids.at(-1)], [target[0], target.at(-1)],
      ...(Number.isSafeInteger(plan.sourceAllocatedMinBinId) && Number.isSafeInteger(plan.sourceAllocatedMaxBinId) ? [[plan.sourceAllocatedMinBinId, plan.sourceAllocatedMaxBinId]] : []),
      [plan.sourceActiveBin - 70, plan.sourceActiveBin + 70], [plan.expectedActiveBin - 70, plan.expectedActiveBin + 70]]
      .flatMap(([min, max]) => sdk.getBinArrayAccountMetasCoverage(new BN(min), new BN(max), new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS)).map(meta => text(meta.pubkey))));
    if (ix.keys.slice(layout.accounts.length).some(meta => !coverage.has(text(meta.pubkey)) || meta.isSigner)) fail('remaining accounts must be selected-pool bin arrays.');
    return { ...decoded, name: decoded.name.replaceAll('_', '').toLowerCase(), accounts };
  };
  const account = (decoded, name, expected) => { if (decoded.accounts[name] !== text(expected)) fail(`unexpected ${name} account.`); };
  const pair = decoded => {
    account(decoded, 'lbpair', poolAddress);
    for (const side of ['X', 'Y']) { account(decoded, `token${side.toLowerCase()}mint`, descriptor[`token${side}`]); account(decoded, `token${side.toLowerCase()}program`, descriptor[`program${side}`]);
      account(decoded, `reserve${side.toLowerCase()}`, sdk.deriveReserve(new PublicKey(descriptor[`token${side}`]), new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS))[0]); }
  };
  const rebalance = (record, withdrawal) => {
    const decoded = decode(source[record.instructionIndex]);
    if (decoded.name !== 'rebalanceliquidity') fail('credit and deposit must use native rebalances.');
    pair(decoded); account(decoded, 'position', positionAddress); account(decoded, 'owner', ownerKey); account(decoded, 'rentpayer', ownerKey);
    account(decoded, 'usertokenx', atas.X); account(decoded, 'usertokeny', atas.Y);
    const params = decoded.data.params, removes = field(params, 'removes'), adds = field(params, 'adds');
    if (Number(field(params, 'maxactivebinslippage')) !== 0 || field(params, 'shouldclaimreward') !== false ||
        Number(field(params, 'activeid')) !== (withdrawal ? plan.sourceActiveBin : plan.expectedActiveBin) ||
        (field(decoded.data, 'remainingaccountsinfo')?.slices ?? []).length !== 0 || !Array.isArray(removes) || !Array.isArray(adds)) fail('price, reward or custom accounts differ.');
    if (withdrawal) {
      const zeroClaimCoverage = compound && adds.length === 1 &&
        Number(field(adds[0], 'mindeltaid')) + plan.sourceActiveBin === plan.sourceAllocatedMinBinId &&
        Number(field(adds[0], 'maxdeltaid')) + plan.sourceActiveBin === plan.sourceAllocatedMaxBinId &&
        ['x0', 'y0', 'deltax', 'deltay'].every(name => raw(field(adds[0], name)) === 0n) &&
        Number(field(adds[0], 'bitflag')) === 0 && field(adds[0], 'favorxinactiveid') === false;
      if ((compound ? !zeroClaimCoverage : adds.length !== 0) || field(params, 'shouldclaimfee') !== claim || Number(field(params, 'shrinkmode')) !== sdk.ShrinkMode.NoShrinkBoth ||
          (compound ? removes.length !== 0 : removes.length !== 1 || Number(field(removes[0], 'bps')) !== 10000 || Number(field(removes[0], 'minbinid')) !== removed || Number(field(removes[0], 'maxbinid')) !== removed) ||
          raw(field(params, 'maxdepositxamount')) !== 0n || raw(field(params, 'maxdeposityamount')) !== 0n ||
          raw(field(params, 'minwithdrawxamount')) !== raw(record.minXRaw) || raw(field(params, 'minwithdrawyamount')) !== raw(record.minYRaw)) fail('withdrawal touches retained principal or differs from guaranteed own credits.');
    } else {
      if (removes.length !== 0 || field(params, 'shouldclaimfee') !== false ||
          Number(field(params, 'shrinkmode')) !== (claim ? sdk.ShrinkMode.ShrinkBoth : sdk.ShrinkMode.NoShrinkBoth) ||
          raw(field(params, 'minwithdrawxamount')) !== 0n || raw(field(params, 'minwithdrawyamount')) !== 0n ||
          raw(field(params, 'maxdepositxamount')) !== raw(record.maxXRaw) || raw(field(params, 'maxdeposityamount')) !== raw(record.maxYRaw) ||
          record.capSemantics !== 'gross' || raw(record.maxXRaw) !== raw(record.grossDebitXRaw) || raw(record.maxYRaw) !== raw(record.grossDebitYRaw)) fail('the Spot deposit cap or removal policy differs.');
      const covered = []; let positive = false; const feeSides = new Set();
      for (const add of adds) {
        const lower = Number(field(add, 'mindeltaid')) + plan.expectedActiveBin, upper = Number(field(add, 'maxdeltaid')) + plan.expectedActiveBin;
        if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower ||
            raw(field(add, 'deltax')) !== 0n || raw(field(add, 'deltay')) !== 0n || Number(field(add, 'bitflag')) !== 0 ||
            lower < plan.minBinId || upper > plan.maxBinId) fail('new deposits must use positive flat Spot parameters within the selected range.');
        positive ||= raw(field(add, 'x0')) > 0n || raw(field(add, 'y0')) > 0n;
        if (compound) {
          const side = upper < plan.expectedActiveBin ? 'Y' : lower > plan.expectedActiveBin ? 'X' : null;
          const min = side === 'Y' ? plan.minBinId : Math.max(plan.minBinId, plan.expectedActiveBin + 1);
          const max = side === 'X' ? plan.maxBinId : Math.min(plan.maxBinId, plan.expectedActiveBin - 1);
          if (!side || feeSides.has(side) || lower !== min || upper !== max || field(add, 'favorxinactiveid') !== false ||
              raw(field(add, side === 'X' ? 'y0' : 'x0')) !== 0n || raw(field(add, side === 'X' ? 'x0' : 'y0')) === 0n ||
              raw(plan[`feeDeposited${side}Raw`]) === 0n || raw(record[`grossDebit${side}Raw`]) < raw(plan[`feeDeposited${side}Raw`])) fail('fees must use only their compatible side, excluding the active bin.');
          feeSides.add(side);
        }
        for (let id = lower; id <= upper; id++) covered.push(id);
      }
      covered.sort((a, b) => a - b);
      if (!positive || raw(record.grossDebitXRaw) + raw(record.grossDebitYRaw) === 0n ||
          JSON.stringify(covered) !== JSON.stringify(compound ? plan.feeDepositBinIds : [added]) ||
          compound && ['X', 'Y'].some(side => feeSides.has(side) !== (raw(plan[`feeDeposited${side}Raw`]) > 0n) ||
            !feeSides.has(side) && raw(record[`grossDebit${side}Raw`]) !== 0n)) fail('Spot deposits change the wrong bins, overlap retained liquidity, or invest nothing.');
    }
  };
  rebalance(ledger.withdrawal, true); if (!claimOnly) rebalance(ledger.deposit, false);
  const credit = { X: raw(ledger.withdrawal.minXRaw) + carry.X, Y: raw(ledger.withdrawal.minYRaw) + carry.Y };
  if (ledger.swap) {
    const swap = ledger.swap, input = swap.inputSide, output = input === 'X' ? 'Y' : 'X', decoded = decode(source[swap.instructionIndex]);
    if (!['X', 'Y'].includes(input) || decoded.name !== 'swap2') fail('only selected-pool exact-input conversion is permitted.');
    pair(decoded); account(decoded, 'user', ownerKey); account(decoded, 'oracle', sdk.deriveOracle(new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS))[0]);
    account(decoded, 'hostfeein', DLMM_PROGRAM_ADDRESS); account(decoded, 'usertokenin', atas[input]); account(decoded, 'usertokenout', atas[output]);
    if (raw(field(decoded.data, 'amountin')) !== raw(swap.amountInRaw) || raw(field(decoded.data, 'minamountout')) !== raw(swap.minOutRaw) ||
        raw(swap.amountInRaw) === 0n || raw(swap.minOutRaw) === 0n || raw(swap.amountInRaw) > credit[input] ||
        (field(decoded.data, 'remainingaccountsinfo')?.slices ?? []).length !== 0) fail('swap exceeds isolated own proceeds.');
    credit[input] -= raw(swap.amountInRaw); credit[output] += raw(swap.minOutRaw);
  }
  const debits = claimOnly ? { grossDebitXRaw: 0n, grossDebitYRaw: 0n } : ledger.deposit;
  for (const side of ['X', 'Y']) if (credit[side] > (1n << 64n) - 1n || raw(debits[`grossDebit${side}Raw`]) > credit[side]) fail('deposit requires spare wallet capital.');
  const lastCoreIndex = claimOnly ? ledger.withdrawal.instructionIndex : ledger.deposit.instructionIndex;
  const core = new Set([ledger.withdrawal.instructionIndex, ledger.deposit?.instructionIndex, ledger.swap?.instructionIndex].filter(Number.isSafeInteger)), wrapIndices = new Set();
  const native = descriptor.nativeSolSide;
  if (hasCarry && native && carry[native] > 0n) {
    const wrap = ledger.nativeCarryWrap;
    if (!wrap || Object.keys(wrap).length !== 3 || !index(wrap.transferInstructionIndex) || wrap.syncInstructionIndex !== wrap.transferInstructionIndex + 1 ||
        wrap.syncInstructionIndex + 1 !== ledger.withdrawal.instructionIndex || raw(wrap.amountRaw) !== carry[native] ||
        !same(source[wrap.transferInstructionIndex], SystemProgram.transfer({ fromPubkey: ownerKey, toPubkey: new PublicKey(atas[native]), lamports: carry[native] })) ||
        !same(source[wrap.syncInstructionIndex], createSyncNativeInstruction(new PublicKey(atas[native]), TOKEN_PROGRAM_ID))) fail('native carry wrapping differs from its exact verified amount.');
    wrapIndices.add(wrap.transferInstructionIndex); wrapIndices.add(wrap.syncInstructionIndex);
  } else if (ledger.nativeCarryWrap !== undefined) fail('native wrapping requires positive native carry.');
  const expectedGuards = hasCarry ? buildPositionBalanceGuards({ owner: ownerKey, pool: descriptor, protectedWalletBalances: plan.protectedWalletBalances }) : [], seen = new Set(); let closes = 0;
  for (const [n, ix] of source.entries()) {
    if (core.has(n) || wrapIndices.has(n)) continue;
    if (hasCarry) {
      const guard = validatePositionBalanceGuard(ix, { owner: ownerKey, pool: descriptor, protectedWalletBalances: plan.protectedWalletBalances });
      if (guard) { if (n <= lastCoreIndex || seen.has(guard)) fail('token floors must appear once after the deposit.'); seen.add(guard); continue; }
    }
    if (text(ix.programId) === DLMM_PROGRAM_ADDRESS) {
      const decoded = decode(ix);
      if (!['initializebinarray', 'initializebinarraybitmapextension'].includes(decoded.name)) fail('an extra liquidity instruction can touch retained principal.');
      account(decoded, 'lbpair', poolAddress); account(decoded, 'funder', ownerKey);
      account(decoded, decoded.name === 'initializebinarray' ? 'binarray' : 'binarraybitmapextension', decoded.name === 'initializebinarray'
        ? sdk.deriveBinArray(new PublicKey(poolAddress), decoded.data.index, new PublicKey(DLMM_PROGRAM_ADDRESS))[0]
        : sdk.deriveBinArrayBitmapExtension(new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS))[0]);
      if (decoded.name === 'initializebinarray') {
        const allowed = new Set([[plan.sourceAllocatedMinBinId, plan.sourceAllocatedMaxBinId], [plan.minBinId, plan.maxBinId]]
          .flatMap(([min, max]) => sdk.getBinArrayAccountMetasCoverage(new BN(min), new BN(max), new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS)).map(meta => text(meta.pubkey))));
        if (!allowed.has(decoded.accounts.binarray)) fail('unneeded pool-array rent is not position funding.');
      }
      continue;
    }
    if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (!ix.data.equals(Buffer.from([1])) || ix.keys.length !== 6 || !['X', 'Y'].some(side => text(ix.keys[0]?.pubkey) === text(ownerKey) && text(ix.keys[1]?.pubkey) === atas[side] &&
          text(ix.keys[2]?.pubkey) === text(ownerKey) && text(ix.keys[3]?.pubkey) === descriptor[`token${side}`] &&
          text(ix.keys[4]?.pubkey) === text(SystemProgram.programId) && text(ix.keys[5]?.pubkey) === descriptor[`program${side}`])) fail('unrelated token-account setup.');
      continue;
    }
    if (native && ix.programId.equals(TOKEN_PROGRAM_ID)) {
      let close; try { close = decodeCloseAccountInstruction(ix); } catch { fail('only the final native close is allowed.'); }
      if (n !== source.length - 1 || text(close.keys.account.pubkey) !== atas[native] || text(close.keys.destination.pubkey) !== text(ownerKey) ||
          text(close.keys.authority.pubkey) !== text(ownerKey) || close.keys.multiSigners.length) fail('native proceeds must return only to their owner.');
      closes++; continue;
    }
    fail('an unrelated program or wallet transfer is present.');
  }
  if (seen.size !== expectedGuards.length || native && closes !== 1) fail('final wallet guards or native close are missing.');
  return { creditXRaw: credit.X, creditYRaw: credit.Y,
    residualXRaw: credit.X - raw(debits.grossDebitXRaw), residualYRaw: credit.Y - raw(debits.grossDebitYRaw) };
}
