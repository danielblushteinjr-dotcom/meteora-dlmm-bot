import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { PublicKey, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, decodeCloseAccountInstruction, createSyncNativeInstruction } from '@solana/spl-token';
import { DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { normalizePoolDescriptor } from './pool-config.mjs';
import { isEdgeBinWidth, edgeRangeWindow, centeredEdgeRangeForSource, isCenteredEdgeRange } from './edge-range.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { centeredActiveEqualRangeForSource, isCenteredActiveEqualRange, minimalActiveEqualRangeForSource } from './equal-bin-plan.mjs';
import { assertProtectedWalletBalances, buildPositionBalanceGuards, validatePositionBalanceGuard } from './position-balance-guards.mjs';
import { assertActiveRecycleCreditLedger } from './active-recycle-credit-ledger.mjs';
import { assertActiveCompatibleCreditLedger } from './active-compatible-credit-ledger.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm');
const BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor'), coder = new BorshInstructionCoder(sdk.IDL);
const fail = message => { throw Object.assign(new Error(`Invalid position-credit ledger: ${message}`), { code: 'POSITION_CREDIT_LEDGER_INVALID' }); };
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const raw = value => {
  if (typeof value !== 'string' && typeof value !== 'bigint' && !BN.isBN(value)) fail('amounts must use exact integers, not JavaScript numbers.');
  const string = String(value);
  if (!/^(0|[1-9]\d*)$/.test(string)) fail('amounts must be unsigned integers.');
  const amount = BigInt(string); if (amount > (1n << 64n) - 1n) fail('amount exceeds u64.'); return amount;
};
const field = (object, name) => {
  const found = Object.entries(object ?? {}).filter(([key]) => key.replaceAll('_', '').toLowerCase() === name);
  if (found.length !== 1) fail(`missing or ambiguous ${name}.`); return found[0][1];
};
const carryFields = ['version', 'receiptId', 'owner', 'poolAddress', 'positionAddress', 'xRaw', 'yRaw'];
function positionCarryAmounts(value) {
  if (value === undefined) return { X: 0n, Y: 0n };
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== carryFields.length ||
      carryFields.some(field => !Object.hasOwn(value, field)) || value.version !== 1 || !/^[0-9a-f]{64}$/.test(value.receiptId ?? '') ||
      ['owner', 'poolAddress', 'positionAddress'].some(field => typeof value[field] !== 'string') ||
      ['xRaw', 'yRaw'].some(field => typeof value[field] !== 'string' || !/^(0|[1-9]\d*)$/.test(value[field]))) fail('position carry metadata is incomplete or malformed.');
  const result = { X: raw(value.xRaw), Y: raw(value.yRaw) };
  if (result.X === 0n && result.Y === 0n) fail('position carry must contain positive verified proceeds.');
  return result;
}
const sameInstruction = (actual, expected) => actual?.programId?.equals(expected.programId) && Buffer.isBuffer(actual.data) && actual.data.equals(expected.data) &&
  Array.isArray(actual.keys) && actual.keys.length === expected.keys.length && actual.keys.every((meta, n) =>
    meta.pubkey.equals(expected.keys[n].pubkey) && meta.isSigner === expected.keys[n].isSigner && meta.isWritable === expected.keys[n].isWritable);
const instructions = plan => {
  if (!Array.isArray(plan.transactions) || plan.transactions.length !== 1 || !Array.isArray(plan.transactions[0]?.instructions)) fail('one atomic instruction container is required.');
  return plan.transactions[0].instructions.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId));
};
export function positionCreditInstructionDigest(source) {
  return createHash('sha256').update(JSON.stringify(source.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId)).map(ix => ({
    program: text(ix.programId), data: Buffer.from(ix.data).toString('hex'),
    keys: ix.keys.map(key => [text(key.pubkey), key.isSigner === true, key.isWritable === true]),
  })))).digest('hex');
}

/** Only guaranteed proceeds of this atomic position withdrawal can fund the swap/add. */
export function positionCreditBudget(ledger) {
  const claimOnly = ledger.strategyVersion === 8 && ledger.kind === 'active_spot' && ledger.deposit === null && ledger.swap === null;
  const debit = claimOnly ? { grossDebitXRaw: 0n, grossDebitYRaw: 0n } : ledger.deposit;
  const declared = [ledger.withdrawal?.minXRaw, ledger.withdrawal?.minYRaw, debit?.grossDebitXRaw, debit?.grossDebitYRaw,
    ...(ledger.swap ? [ledger.swap.amountInRaw, ledger.swap.minOutRaw] : [])];
  if (declared.some(value => typeof value !== 'string' && typeof value !== 'bigint')) fail('declared credits and debits must be BigInts or integer strings.');
  const carry = positionCarryAmounts(ledger.positionCarry);
  const credit = { X: raw(ledger.withdrawal.minXRaw) + carry.X, Y: raw(ledger.withdrawal.minYRaw) + carry.Y };
  if (credit.X > (1n << 64n) - 1n || credit.Y > (1n << 64n) - 1n) fail('combined position credits exceed u64.');
  if (ledger.swap) {
    const side = ledger.swap.inputSide, opposite = side === 'X' ? 'Y' : 'X';
    if (!['X', 'Y'].includes(side)) fail('swap input must be one selected asset.');
    const input = raw(ledger.swap.amountInRaw), output = raw(ledger.swap.minOutRaw);
    if (input === 0n || output === 0n || input > credit[side]) fail('swap exceeds guaranteed position proceeds.');
    credit[side] -= input; credit[opposite] += output;
    if (credit[opposite] > (1n << 64n) - 1n) fail('swap credit exceeds u64.');
  }
  for (const side of ['X', 'Y']) {
    const amount = raw(debit[`grossDebit${side}Raw`]);
    if (amount > credit[side]) fail('deposit would require spare wallet capital.');
  }
  return { creditXRaw: credit.X, creditYRaw: credit.Y,
    residualXRaw: credit.X - raw(debit.grossDebitXRaw), residualYRaw: credit.Y - raw(debit.grossDebitYRaw) };
}

/** Decode and bind the source, swap and deposit; positive caps are own credits only. */
export function assertPositionCreditLedger(plan, { owner, poolAddress, positionAddress } = {}) {
  if (plan?.activeRecycle === true && plan.strategyVersion === 8) return assertActiveCompatibleCreditLedger(plan, { owner, poolAddress, positionAddress });
  if (plan?.activeRecycle === true) return assertActiveRecycleCreditLedger(plan, { owner, poolAddress, positionAddress });
  const activeEqual = plan?.activeEqual === true;
  const activeShift = activeEqual && plan.strategyVersion === 6;
  const activeFields = ['activeModeId', 'activeModeRevision', 'activeModePortfolioFingerprint', 'activeWidth', 'activeAction', 'activeConversionPolicy'];
  const edgeFields = ['edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction', 'conversionPolicy'];
  const activePolicy = activeEqual && [5, 6].includes(plan.strategyVersion) && plan.activeFollow === true && plan.placement === 'active-range' &&
    plan.activeConversionPolicy === 'full' && isBinWidth(plan.activeWidth) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(plan.activeModeId ?? '') &&
    Number.isSafeInteger(plan.activeModeRevision) && plan.activeModeRevision >= 1 && /^[0-9a-f]{64}$/.test(plan.activeModePortfolioFingerprint ?? '') &&
    edgeFields.every(field => plan[field] === undefined);
  const edgePolicy = !activeEqual && plan?.edgeEqual === true && plan.strategyVersion === 4 && plan.activeEqual === undefined &&
    activeFields.every(field => plan[field] === undefined) && plan.activeFollow !== true;
  const ledger = plan?.positionCreditLedger;
  if (!ledger || ledger.version !== 1 || (!activePolicy && !edgePolicy) ||
      plan.distribution !== 'equal-value' || plan.movement !== (activeShift ? 'minimal-shift' : 'recenter') ||
      plan.targetPolicy !== (activeShift ? 'post-swap-edge' : 'post-swap-center') || plan.fundingMode !== 'wallet' ||
      ['manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs'].some(field => plan[field] !== undefined) ||
      ledger.owner !== text(owner) || ledger.poolAddress !== poolAddress || ledger.positionAddress !== positionAddress ||
      plan.positionAddress !== positionAddress || plan.externalSwaps !== false || plan.compoundOnly === true || (plan.signers?.length ?? 0) !== 0) fail('policy or selected-position binding differs.');
  // Shared accounting uses width/action aliases only after validating the
  // original, mutually exclusive authorization. Never emit Edge identity for Active.
  if (activeEqual) plan = { ...plan, edgeWidth: plan.activeWidth, edgeAction: plan.activeAction };
  const validWidth = activeEqual ? isBinWidth : isEdgeBinWidth;
  const centered = activeEqual ? centeredActiveEqualRangeForSource : centeredEdgeRangeForSource;
  const isCentered = activeEqual ? isCenteredActiveEqualRange : isCenteredEdgeRange;
  const descriptor = normalizePoolDescriptor(plan.pool), ownerKey = new PublicKey(owner);
  if (descriptor.address !== poolAddress) fail('pool identity differs.');
  const carry = positionCarryAmounts(ledger.positionCarry);
  const hasCarry = ledger.positionCarry !== undefined;
  let protectedFloors = null;
  if (hasCarry) {
    if (!plan.positionCarry || carryFields.some(field => plan.positionCarry[field] !== ledger.positionCarry[field]) ||
        Object.keys(plan.positionCarry).length !== carryFields.length ||
        ledger.positionCarry.owner !== text(owner) || ledger.positionCarry.poolAddress !== poolAddress || ledger.positionCarry.positionAddress !== positionAddress ||
        plan.authorizedPositionCreditsXRaw !== carry.X || plan.authorizedPositionCreditsYRaw !== carry.Y ||
        typeof plan.assertPositionCarryAuthorized !== 'function' || ledger.kind !== 'external') fail('position carry authorization is not bound to this external rebuild.');
    try { protectedFloors = assertProtectedWalletBalances({ owner: ownerKey, pool: descriptor, protectedWalletBalances: plan.protectedWalletBalances }); }
    catch { fail('protected wallet floors are invalid.'); }
    const baseline = ledger.walletBaseline;
    if (!baseline || Object.keys(baseline).length !== 3 || ['xRaw', 'yRaw', 'nativeLamports'].some(name => typeof baseline[name] !== 'string' || !/^(0|[1-9]\d*)$/.test(baseline[name])) ||
        !ledger.protectedWalletBalances || ['xRaw', 'yRaw', 'nativeLamports'].some(name => ledger.protectedWalletBalances[name] !== plan.protectedWalletBalances[name]) ||
        Object.keys(ledger.protectedWalletBalances).length !== 3) fail('carry wallet baseline differs from its protected floors.');
    for (const side of ['X', 'Y']) {
      const initial = raw(baseline[side === 'X' ? 'xRaw' : 'yRaw']);
      if (side === descriptor.nativeSolSide ? initial !== 0n : initial < carry[side] || protectedFloors[side === 'X' ? 'xRaw' : 'yRaw'] !== initial - carry[side]) fail('token carry exceeds its baseline or weakens the unrelated wallet floor.');
    }
    const nativeCarry = descriptor.nativeSolSide ? carry[descriptor.nativeSolSide] : 0n;
    const nativeFloor = raw(baseline.nativeLamports) - nativeCarry - raw(plan.transactionFeeBudgetLamports) - raw(plan.estimatedRentLamports);
    if (nativeFloor !== protectedFloors.nativeLamports) fail('native floor does not preserve the unrelated wallet balance after bounded carry and costs.');
  } else if (['positionCarry', 'authorizedPositionCreditsXRaw', 'authorizedPositionCreditsYRaw', 'protectedWalletBalances', 'assertPositionCarryAuthorized'].some(name => plan[name] !== undefined) ||
      ['protectedWalletBalances', 'walletBaseline', 'nativeCarryWrap'].some(name => ledger[name] !== undefined)) fail('carry-only fields require verified positive position credits.');
  for (const key of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) {
    if (raw(plan[key]) !== 0n) fail('unrelated wallet funding is forbidden.');
  }
  const source = instructions(plan);
  if (![plan.sourceActiveBin,plan.expectedActiveBin,plan.minBinId,plan.maxBinId,ledger.sourceMinBinId,ledger.sourceMaxBinId].every(Number.isSafeInteger) ||
      !validWidth(plan.edgeWidth) || plan.maxBinId-plan.minBinId+1!==plan.edgeWidth ||
      ledger.sourceMaxBinId<ledger.sourceMinBinId || ledger.sourceMaxBinId-ledger.sourceMinBinId+1>512 ||
      !Array.isArray(plan.fundedBinIds) || plan.fundedBinIds.length!==plan.edgeWidth ||
      plan.fundedBinIds.some((id,index)=>id!==plan.minBinId+index)) fail('source or exact target coverage is invalid.');
  if (typeof ledger.instructionDigest !== 'string' || ledger.instructionDigest !== positionCreditInstructionDigest(source)) fail('instructions changed after quoting.');
  if (!(activeShift ? ['shift_up', 'shift_down', 'resize', 'compound_equal'] : ['recenter', 'resize', 'compound_equal']).includes(plan.edgeAction) ||
      (!activeShift && ['recenter', 'resize'].includes(plan.edgeAction) && !isCentered({ activeBin: plan.expectedActiveBin,
        minBinId: plan.minBinId, maxBinId: plan.maxBinId, width: plan.edgeWidth }))) fail('the rebuilt active bin is not centered in its exact target.');
  const declaresFunded = Object.hasOwn(plan, 'sourceFundedMinBinId') || Object.hasOwn(plan, 'sourceFundedMaxBinId');
  const sourceMin = declaresFunded ? plan.sourceFundedMinBinId : ledger.sourceMinBinId;
  const sourceMax = declaresFunded ? plan.sourceFundedMaxBinId : ledger.sourceMaxBinId;
  if (!Number.isSafeInteger(sourceMin) || !Number.isSafeInteger(sourceMax) || sourceMin > sourceMax ||
      sourceMin < ledger.sourceMinBinId || sourceMax > ledger.sourceMaxBinId) fail('funded source coverage is invalid.');
  let denseActiveSource = false;
  if (activeEqual) {
    const ids = plan.sourceFundedBinIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 512 || ids[0] !== sourceMin || ids.at(-1) !== sourceMax ||
        ids.some((id, index) => !Number.isSafeInteger(id) || id < sourceMin || id > sourceMax || index > 0 && id <= ids[index - 1])) fail('Active source funded bins are incomplete or invalid.');
    denseActiveSource = ids.length === plan.edgeWidth && sourceMax - sourceMin + 1 === plan.edgeWidth && ids.every((id, index) => id === sourceMin + index);
    if (plan.edgeAction === 'resize' && denseActiveSource) fail('Active resize requires a changed width or funded layout.');
  }
  if ((activeShift ? ['shift_up', 'shift_down', 'resize'] : ['recenter', 'resize']).includes(plan.edgeAction)) {
    const centeredTarget = (activeShift ? minimalActiveEqualRangeForSource : centered)({ activeBin: plan.expectedActiveBin, width: plan.edgeWidth,
      sourceMinBinId: sourceMin, sourceMaxBinId: sourceMax });
    if (centeredTarget.minBinId !== plan.minBinId || centeredTarget.maxBinId !== plan.maxBinId) fail('the target differs from the authorized post-swap range.');
    if (activeShift && ['shift_up', 'shift_down'].includes(plan.edgeAction)) {
      const up = plan.edgeAction === 'shift_up';
      if (!denseActiveSource || (up ? plan.sourceActiveBin <= sourceMax || plan.expectedActiveBin <= sourceMax || plan.maxBinId !== plan.expectedActiveBin
        : plan.sourceActiveBin >= sourceMin || plan.expectedActiveBin >= sourceMin || plan.minBinId !== plan.expectedActiveBin)) {
        fail('Active shifts require the matching full-range exit and final active edge.');
      }
    } else if (plan.edgeAction === 'recenter') {
      if (sourceMax - sourceMin + 1 !== plan.edgeWidth) fail('recenter requires the selected funded source width.');
      if (activeEqual) {
        if (!denseActiveSource || plan.sourceActiveBin >= sourceMin && plan.sourceActiveBin <= sourceMax) fail('Active recenter requires price outside the full source range.');
      } else {
        const sourceWindow = edgeRangeWindow({ minBinId: sourceMin, maxBinId: sourceMax, width: plan.edgeWidth });
        if (plan.sourceActiveBin >= sourceWindow.innerMinBinId && plan.sourceActiveBin <= sourceWindow.innerMaxBinId) fail('recenter requires an outer-edge source trigger.');
      }
    }
  } else {
    if (sourceMax - sourceMin + 1 !== plan.edgeWidth || plan.claimsFees !== true ||
        plan.minBinId !== sourceMin || plan.maxBinId !== sourceMax) fail('equal fee compounding must preserve the funded source window.');
    const sourceWindow = activeEqual ? { innerMinBinId: sourceMin, innerMaxBinId: sourceMax }
      : edgeRangeWindow({ minBinId: sourceMin, maxBinId: sourceMax, width: plan.edgeWidth });
    if (activeEqual && !denseActiveSource || plan.sourceActiveBin < sourceWindow.innerMinBinId || plan.sourceActiveBin > sourceWindow.innerMaxBinId ||
        plan.expectedActiveBin < sourceMin || plan.expectedActiveBin > sourceMax) fail('equal fee compounding changed its authorized source or final window.');
  }
  const declaresAllocation = Object.hasOwn(plan, 'sourceAllocatedMinBinId') || Object.hasOwn(plan, 'sourceAllocatedMaxBinId');
  let sourceAllocation = null;
  if (declaresAllocation) {
    const lower = plan.sourceAllocatedMinBinId, upper = plan.sourceAllocatedMaxBinId;
    if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || lower < -2147483648 || upper > 2147483647 ||
        lower > ledger.sourceMinBinId || upper < ledger.sourceMaxBinId || upper < lower || upper - lower + 1 > 512) {
      fail('selected-position allocated source coverage is invalid.');
    }
    sourceAllocation = [lower, upper];
  }
  const index = value => Number.isSafeInteger(value) && value >= 0 && value < source.length;
  const internal = ledger.kind === 'internal', recycle = ledger.kind === 'recycle', retainActive = ledger.kind === 'retain_active';
  if (activeEqual && ![undefined, 'internal', 'external'].includes(ledger.kind)) fail('Active equal-value plans require a full own-position withdrawal.');
  const inactiveWithdrawal = recycle || retainActive;
  if (ledger.kind !== undefined && !['internal','external','recycle','retain_active'].includes(ledger.kind)) fail('unknown credit operation.');
  if (inactiveWithdrawal) {
    const oldMin = ledger.sourceMinBinId, oldMax = ledger.sourceMaxBinId;
    const oldWidth = oldMax - oldMin + 1;
    const window = oldWidth === plan.edgeWidth ? edgeRangeWindow({ minBinId: oldMin, maxBinId: oldMax, width: plan.edgeWidth }) : null;
    const validAction = plan.edgeAction === 'resize' ? oldWidth >= 2 && oldWidth !== plan.edgeWidth
      : plan.edgeAction === 'recenter' && window &&
        (plan.sourceActiveBin < window.innerMinBinId || plan.sourceActiveBin > window.innerMaxBinId);
    const ranges = [];
    if (oldMin < plan.sourceActiveBin) ranges.push({ minBinId: oldMin, maxBinId: Math.min(oldMax, plan.sourceActiveBin - 1) });
    if (oldMax > plan.sourceActiveBin) ranges.push({ minBinId: Math.max(oldMin, plan.sourceActiveBin + 1), maxBinId: oldMax });
    if (!validAction ||
        plan.claimsFees !== false ||
        !Array.isArray(ledger.withdrawal?.ranges) || ledger.withdrawal.ranges.length !== ranges.length ||
        [...ledger.withdrawal.ranges].some((range, index) => range?.minBinId !== ranges[index].minBinId || range?.maxBinId !== ranges[index].maxBinId) ||
        Object.hasOwn(ledger.withdrawal, 'minBinId') || Object.hasOwn(ledger.withdrawal, 'maxBinId') ||
        (recycle && (ledger.recycle?.minBinId !== ledger.sourceMinBinId || ledger.recycle?.maxBinId !== ledger.sourceMaxBinId))) {
      fail('inactive withdrawal requires every inactive source bin and an authorized centered recenter or width resize without fee claims.');
    }
    if (retainActive && (ledger.retainActiveBinId !== plan.sourceActiveBin || plan.expectedActiveBin !== plan.sourceActiveBin ||
        plan.sourceActiveBin < oldMin || plan.sourceActiveBin > oldMax ||
        plan.sourceActiveBin < plan.minBinId || plan.sourceActiveBin > plan.maxBinId)) {
      fail('retained active liquidity must stay in the same active bin inside both selected windows.');
    }
  }
  if (!recycle && ledger.recycle !== undefined) fail('recycling coverage requires the recycle credit operation.');
  if (!retainActive && ledger.retainActiveBinId !== undefined) fail('retained active metadata requires the retain_active credit operation.');
  if (!index(ledger.withdrawal?.instructionIndex) || !index(ledger.deposit?.instructionIndex) ||
      (internal ? ledger.withdrawal.instructionIndex !== ledger.deposit.instructionIndex || ledger.swap != null || plan.sourceActiveBin !== plan.expectedActiveBin
        : ledger.withdrawal.instructionIndex >= ledger.deposit.instructionIndex) ||
      (ledger.swap && (!index(ledger.swap.instructionIndex) || ledger.swap.instructionIndex <= ledger.withdrawal.instructionIndex || ledger.swap.instructionIndex >= ledger.deposit.instructionIndex))) fail('instruction ordering differs.');
  const atas = Object.fromEntries(['X', 'Y'].map(side => [side, getAssociatedTokenAddressSync(new PublicKey(descriptor[`token${side}`]), ownerKey,
    false, new PublicKey(descriptor[`program${side}`])).toBase58()]));
  const decode = ix => {
    if (text(ix.programId) !== DLMM_PROGRAM_ADDRESS) fail('financial instruction uses another program.');
    const result = coder.decode(ix.data); if (!result) fail('financial instruction cannot be decoded.');
    const layout = sdk.IDL.instructions.find(item => item.name.replaceAll('_', '').toLowerCase() === result.name.replaceAll('_', '').toLowerCase());
    if (!layout || ix.keys.length < layout.accounts.length) fail('financial instruction accounts are incomplete.');
    const accounts = Object.fromEntries(layout.accounts.map((meta, n) => [meta.name.replaceAll('_', '').toLowerCase(), text(ix.keys[n].pubkey)]));
    const coverage = new Set([[ledger.sourceMinBinId,ledger.sourceMaxBinId],...(sourceAllocation ? [sourceAllocation] : []),[plan.minBinId,plan.maxBinId],
      [plan.sourceActiveBin-70,plan.sourceActiveBin+70],[plan.expectedActiveBin-70,plan.expectedActiveBin+70]]
      .flatMap(([min,max])=>sdk.getBinArrayAccountMetasCoverage(new BN(min),new BN(max),new PublicKey(poolAddress),new PublicKey(DLMM_PROGRAM_ADDRESS)).map(meta=>text(meta.pubkey))));
    if (ix.keys.slice(layout.accounts.length).some(meta=>!coverage.has(text(meta.pubkey)) || meta.isSigner)) fail('remaining accounts must be selected-pool bin arrays.');
    return { ...result, normalizedName: result.name.replaceAll('_', '').toLowerCase(), accounts };
  };
  const account = (decoded, name, expected) => { if (decoded.accounts[name] !== text(expected)) fail(`unexpected ${name} account.`); };
  const pair = decoded => {
    account(decoded, 'lbpair', poolAddress);
    account(decoded, 'tokenxmint', descriptor.tokenX); account(decoded, 'tokenymint', descriptor.tokenY);
    account(decoded, 'tokenxprogram', descriptor.programX); account(decoded, 'tokenyprogram', descriptor.programY);
    for (const side of ['X','Y']) account(decoded, `reserve${side.toLowerCase()}`,
      sdk.deriveReserve(new PublicKey(descriptor[`token${side}`]), new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS))[0]);
  };
  const rebalance = (record, phase) => {
    const decoded = decode(source[record.instructionIndex]);
    if (decoded.normalizedName !== 'rebalanceliquidity') fail('source/add must be native rebalance instructions.');
    pair(decoded); account(decoded, 'position', positionAddress); account(decoded, 'owner', ownerKey);
    account(decoded, 'rentpayer', ownerKey); account(decoded, 'usertokenx', atas.X); account(decoded, 'usertokeny', atas.Y);
    const params = decoded.data.params;
    if (Number(field(params, 'maxactivebinslippage')) !== 0 || field(params, 'shouldclaimreward') !== false ||
        Number(field(params, 'activeid')) !== (phase === 'withdraw' ? plan.sourceActiveBin : plan.expectedActiveBin)) fail('price or reward guard differs.');
    if ((field(decoded.data, 'remainingaccountsinfo')?.slices ?? []).length !== 0) fail('custom transfer accounts are forbidden.');
    const removes = field(params, 'removes'), adds = field(params, 'adds');
    if (!Array.isArray(removes) || !Array.isArray(adds)) fail('invalid native ranges.');
    if (phase === 'withdraw' || internal) {
      const ranges = inactiveWithdrawal ? ledger.withdrawal.ranges : [{ minBinId: ledger.sourceMinBinId, maxBinId: ledger.sourceMaxBinId }];
      const validRemovals = removes.length === ranges.length && removes.every((remove, index) => Number(field(remove, 'bps')) === 10000 &&
        Number(field(remove, 'minbinid')) === ranges[index].minBinId && Number(field(remove, 'maxbinid')) === ranges[index].maxBinId);
      if ((!internal && adds.length !== 0) || !validRemovals ||
          (!internal && Number(field(params, 'shrinkmode')) !== sdk.ShrinkMode.NoShrinkBoth) ||
          !Number.isSafeInteger(ledger.sourceMinBinId) || !Number.isSafeInteger(ledger.sourceMaxBinId) ||
          ledger.sourceMaxBinId < ledger.sourceMinBinId || ledger.sourceMaxBinId - ledger.sourceMinBinId + 1 > 512 ||
          raw(field(params, 'maxdepositxamount')) !== 0n || raw(field(params, 'maxdeposityamount')) !== 0n ||
          raw(field(params, 'minwithdrawxamount')) !== raw(record.minXRaw) || raw(field(params, 'minwithdrawyamount')) !== raw(record.minYRaw) ||
          field(params, 'shouldclaimfee') !== plan.claimsFees) fail('withdrawal is not the guaranteed own-position credit.');
    }
    if (phase === 'deposit' || internal) {
      const deposit = internal ? ledger.deposit : record;
      const validRecycleRemoval = recycle && removes.length === 1 && Number(field(removes[0], 'bps')) === 10000 &&
        Number(field(removes[0], 'minbinid')) === ledger.recycle.minBinId && Number(field(removes[0], 'maxbinid')) === ledger.recycle.maxBinId;
      if ((!internal && (recycle ? !validRecycleRemoval : removes.length !== 0)) || adds.length < 1 || (!internal && field(params, 'shouldclaimfee') !== false) ||
          (!internal && (raw(field(params, 'minwithdrawxamount')) !== 0n || raw(field(params, 'minwithdrawyamount')) !== 0n)) ||
          raw(field(params, 'maxdepositxamount')) !== raw(deposit.maxXRaw) || raw(field(params, 'maxdeposityamount')) !== raw(deposit.maxYRaw)) fail('deposit cap or fee policy differs.');
      // Deployed cap semantics are verified by the adapter probe before enabling
      // equal-mode execution; the gross debit must never exceed its encoded cap.
      if (deposit.capSemantics !== 'gross' || raw(deposit.maxXRaw) !== raw(deposit.grossDebitXRaw) || raw(deposit.maxYRaw) !== raw(deposit.grossDebitYRaw) ||
          (internal && (raw(deposit.maxXRaw)!==0n || raw(deposit.maxYRaw)!==0n))) fail('deposit gross-debit certificate differs.');
      const covered = [];
      for (const add of adds) {
        const lower = Number(field(add, 'mindeltaid')) + plan.expectedActiveBin, upper = Number(field(add, 'maxdeltaid')) + plan.expectedActiveBin;
        if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower || lower < plan.minBinId || upper > plan.maxBinId) fail('add extends outside the selected window.');
        for (let id = lower; id <= upper; id++) covered.push(id);
      }
      covered.sort((a,b) => a-b);
      const expectedAdds = retainActive ? plan.fundedBinIds.filter(binId => binId !== ledger.retainActiveBinId) : plan.fundedBinIds;
      if (JSON.stringify(covered) !== JSON.stringify(expectedAdds)) fail('add ranges do not cover each target bin exactly once while preserving retained active liquidity.');
    }
    return decoded;
  };
  rebalance(ledger.withdrawal, 'withdraw'); if (!internal) rebalance(ledger.deposit, 'deposit');
  if (ledger.swap) {
    const decoded = decode(source[ledger.swap.instructionIndex]);
    if (decoded.normalizedName !== 'swap2') fail('only a same-pool exact-input swap is supported.');
    pair(decoded); account(decoded, 'user', ownerKey);
    account(decoded, 'oracle', sdk.deriveOracle(new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS))[0]);
    account(decoded, 'hostfeein', DLMM_PROGRAM_ADDRESS);
    account(decoded, 'usertokenin', atas[ledger.swap.inputSide]); account(decoded, 'usertokenout', atas[ledger.swap.inputSide === 'X' ? 'Y' : 'X']);
    if (raw(field(decoded.data, 'amountin')) !== raw(ledger.swap.amountInRaw) || raw(field(decoded.data, 'minamountout')) !== raw(ledger.swap.minOutRaw) ||
        (field(decoded.data, 'remainingaccountsinfo')?.slices ?? []).length !== 0) fail('swap input, minimum output or custom accounts differ.');
  }
  const core = new Set([ledger.withdrawal.instructionIndex, ledger.deposit.instructionIndex, ledger.swap?.instructionIndex].filter(Number.isSafeInteger));
  const nativeSide = descriptor.nativeSolSide; let nativeCloses = 0;
  const carryWrapIndices = new Set();
  if (hasCarry && nativeSide && carry[nativeSide] > 0n) {
    const wrap = ledger.nativeCarryWrap;
    if (!wrap || Object.keys(wrap).length !== 3 || !index(wrap.transferInstructionIndex) || !index(wrap.syncInstructionIndex) ||
        wrap.syncInstructionIndex !== wrap.transferInstructionIndex + 1 || wrap.syncInstructionIndex + 1 !== ledger.withdrawal.instructionIndex ||
        typeof wrap.amountRaw !== 'string' || raw(wrap.amountRaw) !== carry[nativeSide] ||
        !sameInstruction(source[wrap.transferInstructionIndex], SystemProgram.transfer({ fromPubkey: ownerKey, toPubkey: new PublicKey(atas[nativeSide]), lamports: carry[nativeSide] })) ||
        !sameInstruction(source[wrap.syncInstructionIndex], createSyncNativeInstruction(new PublicKey(atas[nativeSide]), TOKEN_PROGRAM_ID))) fail('native carry wrapping must use the exact verified credit and selected wrapped-SOL account.');
    carryWrapIndices.add(wrap.transferInstructionIndex); carryWrapIndices.add(wrap.syncInstructionIndex);
  } else if (ledger.nativeCarryWrap !== undefined) fail('native wrapping requires positive verified native carry.');
  const expectedTokenGuards = hasCarry ? buildPositionBalanceGuards({ owner: ownerKey, pool: descriptor, protectedWalletBalances: plan.protectedWalletBalances }) : [];
  const seenTokenGuards = new Set();
  for (const [n, ix] of source.entries()) {
    if (core.has(n)) continue;
    if (carryWrapIndices.has(n)) continue;
    if (hasCarry) {
      const guard = validatePositionBalanceGuard(ix, { owner: ownerKey, pool: descriptor, protectedWalletBalances: plan.protectedWalletBalances });
      if (guard) {
        if (n <= ledger.deposit.instructionIndex || seenTokenGuards.has(guard)) fail('protected wallet guards must appear exactly once after the final deposit.');
        seenTokenGuards.add(guard); continue;
      }
    }
    if (text(ix.programId) === DLMM_PROGRAM_ADDRESS) {
      const decoded = decode(ix);
      if (!['initializebinarray', 'initializebinarraybitmapextension'].includes(decoded.normalizedName)) fail('unrelated liquidity instruction.');
      account(decoded, 'lbpair', poolAddress); account(decoded, 'funder', ownerKey);
      if (decoded.normalizedName === 'initializebinarray') account(decoded, 'binarray',
        sdk.deriveBinArray(new PublicKey(poolAddress), decoded.data.index, new PublicKey(DLMM_PROGRAM_ADDRESS))[0]);
      else account(decoded, 'binarraybitmapextension', sdk.deriveBinArrayBitmapExtension(new PublicKey(poolAddress), new PublicKey(DLMM_PROGRAM_ADDRESS))[0]);
      continue;
    }
    if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (!ix.data.equals(Buffer.from([1])) || !['X','Y'].some(side => text(ix.keys[0]?.pubkey) === text(ownerKey) &&
        text(ix.keys[1]?.pubkey) === atas[side] && text(ix.keys[2]?.pubkey) === text(ownerKey) && text(ix.keys[3]?.pubkey) === descriptor[`token${side}`] &&
        text(ix.keys[4]?.pubkey) === text(SystemProgram.programId) && text(ix.keys[5]?.pubkey) === descriptor[`program${side}`])) fail('unrelated receiving-account setup.');
      continue;
    }
    if (nativeSide && ix.programId.equals(TOKEN_PROGRAM_ID)) {
      let close; try { close = decodeCloseAccountInstruction(ix); } catch { fail('only final wrapped-SOL close is permitted.'); }
      if (n !== source.length-1 || text(close.keys.account.pubkey) !== atas[nativeSide] || text(close.keys.destination.pubkey) !== text(ownerKey) ||
          text(close.keys.authority.pubkey) !== text(ownerKey) || close.keys.multiSigners.length !== 0) fail('unrelated token close or destination.');
      nativeCloses++;
      continue;
    }
    fail('unrelated program or wallet wrapping transfer.');
  }
  if (seenTokenGuards.size !== expectedTokenGuards.length) fail('the final unrelated token balance guards are missing.');
  if (nativeSide && nativeCloses !== 1) fail('wrapped SOL must return to the owner only after the final deposit.');
  return positionCreditBudget(ledger);
}
