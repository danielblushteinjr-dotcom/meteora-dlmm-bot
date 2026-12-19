import { createRequire } from 'node:module';
import { compoundWait } from './fee-compounding.mjs';
import { associatedTokenAccountSize } from './transfer-fees.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';
import { boundedSpotBuilder } from './spot-parameters.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm');
const { BorshInstructionCoder } = require('@coral-xyz/anchor');
const { PublicKey, Transaction, TransactionInstruction, SystemProgram } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction, unpackAccount } = require('@solana/spl-token');
const BN = require('bn.js'), coder = new BorshInstructionCoder(sdk.IDL), bn = value => new BN(String(value));
const nativeMint = 'So11111111111111111111111111111111111111112', Q64 = 1n << 64n;

/** Harvest every allocated bin through add coverage, then deposit only its fees. */
export async function buildNativeFeeRebalanceTransaction({ connection, pool, descriptor, owner, current, placement, feeXRaw, feeYRaw }) {
  const nativeSide = descriptor.tokenX === nativeMint ? 'X' : descriptor.tokenY === nativeMint ? 'Y' : null;
  if (!nativeSide || (nativeSide === 'X' ? feeXRaw : feeYRaw) <= 0n) throw compoundWait('There are no native SOL fees to compound.');
  if (descriptor[`program${nativeSide}`] !== TOKEN_PROGRAM_ID.toBase58()) throw new Error('Wrapped SOL must use its verified classic token program.');
  const data = current.sdkPosition.positionData, lower = data.lowerBinId, upper = data.upperBinId;
  if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower || upper - lower + 1 > 512) {
    throw compoundWait('Fee compounding waits for a supported allocated position range.');
  }
  const adds = [];
  let grossX = 0n, grossY = 0n;
  for (const deposit of placement.deposits) {
    if (deposit.minBinId !== deposit.maxBinId || !current.fundedBinIds.includes(deposit.minBinId)) {
      throw new Error('Fee-only additions must stay in existing funded bins.');
    }
    const minDeltaId = bn(deposit.minBinId - pool.lbPair.activeId), maxDeltaId = bn(deposit.maxBinId - pool.lbPair.activeId);
    const strategy = sdk.buildLiquidityStrategyParameters(bn(deposit.side === 'X' ? deposit.amountRaw : 0n),
      bn(deposit.side === 'Y' ? deposit.amountRaw : 0n), minDeltaId, maxDeltaId, bn(pool.lbPair.binStep),
      deposit.favorXInActiveBin, bn(pool.lbPair.activeId), boundedSpotBuilder());
    // Each segment is one bin. This is the pinned SDK's exact raw-amount conversion.
    if (!strategy.deltaX.isZero() || !strategy.deltaY.isZero()) throw new Error('Unexpected single-bin fee strategy.');
    const amountX = BigInt(strategy.x0.toString()) * BigInt(sdk.getQPriceFromId(bn(-deposit.minBinId), bn(pool.lbPair.binStep)).toString()) / Q64;
    const amountY = BigInt(strategy.y0.toString());
    grossX += amountX; grossY += amountY;
    const encoded = sdk.buildBitFlagAndNegateStrategyParameters(strategy.x0, strategy.y0, strategy.deltaX, strategy.deltaY);
    adds.push({ min_delta_id: minDeltaId.toNumber(), max_delta_id: maxDeltaId.toNumber(), x0: encoded.x0, y0: encoded.y0,
      delta_x: encoded.deltaX, delta_y: encoded.deltaY, bit_flag: encoded.bitFlag,
      favor_x_in_active_id: deposit.favorXInActiveBin, padding: Array(16).fill(0) });
  }
  if ((feeXRaw > 0n ? grossX <= 0n || grossX > feeXRaw : grossX !== 0n) ||
      (feeYRaw > 0n ? grossY <= 0n || grossY > feeYRaw : grossY !== 0n)) {
    throw compoundWait('The existing bins cannot represent both fee deposits at raw-token precision.');
  }
  const residualX = feeXRaw - grossX, residualY = feeYRaw - grossY;
  // The deployed program rejects zero-bps removals. Empty removes alone claim
  // only bins touched by adds. Zero-amount gaps touch historical fee bins while
  // retaining every principal share and leaving the funded layout unchanged.
  const realAdds = adds.splice(0).sort((a, b) => a.min_delta_id - b.min_delta_id);
  const zeroAdd = (minimum, maximum) => ({ min_delta_id: minimum - pool.lbPair.activeId,
    max_delta_id: maximum - pool.lbPair.activeId, x0: bn(0), y0: bn(0), delta_x: bn(0), delta_y: bn(0),
    bit_flag: 0, favor_x_in_active_id: false, padding: Array(16).fill(0) });
  let cursor = lower;
  for (const add of realAdds) {
    const binId = add.min_delta_id + pool.lbPair.activeId;
    if (add.min_delta_id !== add.max_delta_id || binId < cursor || binId > upper) throw new Error('Fee deposit coverage is invalid.');
    if (cursor < binId) adds.push(zeroAdd(cursor, binId - 1));
    adds.push(add);
    cursor = binId + 1;
  }
  if (cursor <= upper) adds.push(zeroAdd(cursor, upper));
  const userX = getAssociatedTokenAddressSync(new PublicKey(descriptor.tokenX), owner, false, new PublicKey(descriptor.programX));
  const userY = getAssociatedTokenAddressSync(new PublicKey(descriptor.tokenY), owner, false, new PublicKey(descriptor.programY));
  const atas = await connection.getMultipleAccountsInfo([userX, userY], 'confirmed');
  if (!Array.isArray(atas) || atas.length !== 2) throw new Error('Incomplete fee receiving-account inspection.');
  const transaction = new Transaction();
  let estimatedRentLamports = 0n;
  for (const [index, side] of ['X', 'Y'].entries()) {
    const address = index === 0 ? userX : userY, program = new PublicKey(descriptor[`program${side}`]);
    const mint = new PublicKey(descriptor[`token${side}`]);
    if (atas[index] === null) {
      const size = associatedTokenAccountSize(side === 'X' ? pool.tokenX.mint : pool.tokenY.mint, program);
      const rent = await connection.getMinimumBalanceForRentExemption(size, 'confirmed');
      if (!Number.isSafeInteger(rent) || rent < 0) throw new Error('Invalid fee receiving-account rent.');
      estimatedRentLamports += BigInt(rent);
      transaction.add(createAssociatedTokenAccountIdempotentInstruction(owner, address, owner, mint, program));
    } else {
      const account = unpackAccount(address, atas[index], program);
      if (!account.owner.equals(owner) || !account.mint.equals(mint)) throw new Error('Unexpected fee receiving-account identity.');
      assertPublicTokenAccountExtensions(account);
      if (side === nativeSide && account.amount !== 0n) throw new Error('Unwrap existing wrapped SOL before fee compounding.');
    }
  }
  const programId = pool.program.programId, [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], programId);
  const overflow = [lower, upper, ...placement.deposits.map(deposit => deposit.minBinId)]
    .some(binId => sdk.isOverflowDefaultBinArrayBitmap(sdk.binIdToBinArrayIndex(bn(binId))));
  const bitmap = overflow ? sdk.deriveBinArrayBitmapExtension(pool.pubkey, programId)[0] : programId;
  const accounts = { position: new PublicKey(current.address), lb_pair: pool.pubkey, bin_array_bitmap_extension: bitmap,
    user_token_x: userX, user_token_y: userY, reserve_x: pool.lbPair.reserveX, reserve_y: pool.lbPair.reserveY,
    token_x_mint: new PublicKey(descriptor.tokenX), token_y_mint: new PublicKey(descriptor.tokenY), owner, rent_payer: owner,
    token_x_program: new PublicKey(descriptor.programX), token_y_program: new PublicKey(descriptor.programY),
    memo_program: sdk.MEMO_PROGRAM_ID, system_program: SystemProgram.programId, event_authority: eventAuthority, program: programId };
  const layout = sdk.IDL.instructions.find(item => item.name === 'rebalance_liquidity');
  const params = { active_id: pool.lbPair.activeId, max_active_bin_slippage: 0, should_claim_fee: true, should_claim_reward: false,
    min_withdraw_x_amount: bn(residualX), max_deposit_x_amount: bn(0), min_withdraw_y_amount: bn(residualY), max_deposit_y_amount: bn(0),
    shrink_mode: sdk.ShrinkMode.NoShrinkBoth, padding: Array(31).fill(0), removes: [], adds };
  const instruction = new TransactionInstruction({ programId,
    data: coder.encode('rebalance_liquidity', { params, remaining_accounts_info: { slices: [] } }),
    keys: [...layout.accounts.map(meta => ({ pubkey: accounts[meta.name], isSigner: meta.signer === true,
      isWritable: meta.writable === true && !(meta.optional && accounts[meta.name].equals(programId)) })),
    // Global fee claiming must also cover historical allocated bins, not only adds.
    ...sdk.getBinArrayAccountMetasCoverage(bn(lower), bn(upper), pool.pubkey, programId)] });
  transaction.add(instruction, createCloseAccountInstruction(nativeSide === 'X' ? userX : userY, owner, owner, [], TOKEN_PROGRAM_ID));
  return { transaction, estimatedRentLamports, nativeSide, grossTargetXRaw: grossX, grossTargetYRaw: grossY,
    residualXRaw: residualX, residualYRaw: residualY, adds, method: 'native_zero_wallet_claim_add' };
}
