import { createRequire } from 'node:module';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { equalAtaSetup, equalBinSetup, equalNativeInstruction } from './equal-edge-instructions.mjs';
import { DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const key = value => value instanceof PublicKey ? value : new PublicKey(value);
const raw = (value, label) => {
  if (typeof value !== 'bigint' && typeof value !== 'string' && !BN.isBN(value)) throw new Error(`Invalid native rebalance ${label}.`);
  const valueText = text(value);
  if (!/^\d+$/.test(valueText) || BigInt(valueText) > 0xffffffffffffffffn) throw new Error(`Invalid native rebalance ${label}.`);
  return BigInt(valueText);
};

/** Build the pinned SDK's zero-wallet rebalance without its discarded CU simulation. */
export async function buildNativeRebalanceInstructions({ connection, pool, descriptor, owner, current, response, compoundFees }) {
  owner = key(owner);
  const quoted = response?.rebalancePosition, simulation = response?.simulationResult;
  if (!quoted || !simulation || typeof compoundFees !== 'boolean' || quoted.shouldClaimFee !== compoundFees ||
      quoted.shouldClaimReward !== false || text(quoted.owner) !== text(owner) || text(quoted.address) !== current.address ||
      text(pool.pubkey) !== descriptor.address || text(pool.program.programId) !== DLMM_PROGRAM_ADDRESS ||
      quoted.lbPair?.activeId !== pool.lbPair.activeId || !Number.isSafeInteger(pool.lbPair.activeId) ||
      text(quoted.lbPair.tokenXMint) !== descriptor.tokenX || text(quoted.lbPair.tokenYMint) !== descriptor.tokenY) {
    throw new Error('Native rebalance quote does not match the selected zero-wallet position.');
  }
  if (raw(simulation.actualAmountXDeposited, 'wallet X debit') !== 0n || raw(simulation.actualAmountYDeposited, 'wallet Y debit') !== 0n) {
    throw new Error('Native rebalance construction cannot authorize wallet liquidity deposits.');
  }
  if (!Array.isArray(simulation.depositParams) || !Array.isArray(simulation.withdrawParams) ||
      simulation.depositParams.length === 0 || simulation.withdrawParams.length !== 1) {
    throw new Error('Native rebalance requires quoted additions and one own-position withdrawal.');
  }
  // This path intentionally supports only public transfers, without transfer hooks or rewards.
  const hooks = pool.getPotentialToken2022IxDataAndAccounts?.(sdk.ActionType.Liquidity);
  if (!hooks || !Array.isArray(hooks.slices) || !Array.isArray(hooks.accounts) || hooks.accounts.length !== 0 ||
      hooks.slices.some(slice => slice.length !== 0)) throw new Error('Native rebalance cannot include transfer-hook accounts.');
  const adds = simulation.depositParams.map(add => ({ min_delta_id: add.minDeltaId, max_delta_id: add.maxDeltaId,
    x0: add.x0, y0: add.y0, delta_x: add.deltaX, delta_y: add.deltaY, bit_flag: add.bitFlag,
    favor_x_in_active_id: add.favorXInActiveId, padding: add.padding }));
  const removes = simulation.withdrawParams.map(remove => ({ min_bin_id: remove.minBinId, max_bin_id: remove.maxBinId,
    bps: remove.bps, padding: remove.padding }));
  const core = equalNativeInstruction({ pool, descriptor, owner, current, activeBin: pool.lbPair.activeId,
    minXRaw: raw(simulation.actualAmountXWithdrawn, 'X proceeds'), minYRaw: raw(simulation.actualAmountYWithdrawn, 'Y proceeds'),
    claimFees: compoundFees, adds, removes, shrinkMode: sdk.ShrinkMode.ShrinkBoth });
  // Preserve the SDK's two zero-length transfer-hook slice descriptors exactly.
  core.instruction.data = pool.program.coder.instruction.encode('rebalanceLiquidity', {
    params: { adds: simulation.depositParams, removes: simulation.withdrawParams, activeId: pool.lbPair.activeId,
      shouldClaimFee: compoundFees, shouldClaimReward: false, maxActiveBinSlippage: 0,
      maxDepositXAmount: simulation.actualAmountXDeposited, maxDepositYAmount: simulation.actualAmountYDeposited,
      minWithdrawXAmount: simulation.actualAmountXWithdrawn, minWithdrawYAmount: simulation.actualAmountYWithdrawn,
      shrinkMode: sdk.ShrinkMode.ShrinkBoth, padding: sdk.REBALANCE_POSITION_PADDING },
    remainingAccountsInfo: { slices: hooks.slices },
  });
  const atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(key(descriptor[`token${side}`]), owner, false, key(descriptor[`program${side}`])));
  const bitmap = !core.coverage.binArrayBitmap.equals(pool.program.programId) ? [core.coverage.binArrayBitmap] : [];
  const addresses = [...new Map([...core.arrays, ...bitmap, ...atas].map(address => [text(address), address])).values()];
  const fetched = await connection.getMultipleAccountsInfo(addresses, 'confirmed');
  if (!Array.isArray(fetched) || fetched.length !== addresses.length || [...fetched].some(account => account === undefined)) {
    throw new Error('Native rebalance setup snapshot is incomplete.');
  }
  const accounts = Object.fromEntries(addresses.map((address, index) => [text(address), fetched[index]]));
  for (const [address, name] of [...core.arrays.map(address => [address, 'binArray']), ...bitmap.map(address => [address, 'binArrayBitmapExtension'])]) {
    const account = accounts[text(address)];
    if (account === null) continue;
    if (text(account.owner) !== DLMM_PROGRAM_ADDRESS || !Buffer.isBuffer(account.data) ||
        text(sdk.decodeAccount(pool.program, name, account.data).lbPair) !== descriptor.address) {
      throw new Error('Native rebalance setup account belongs to another pool or program.');
    }
  }
  const setup = await equalBinSetup({ connection, pool, descriptor, owner, coverage: core.coverage, accounts });
  const ata = await equalAtaSetup({ connection, pool, descriptor, owner, accountSnapshot: accounts });
  const arrayKeys = new Set(core.arrays.map(text));
  const initBinArrayInstructions = setup.instructions.filter(instruction => instruction.keys.some(meta => arrayKeys.has(text(meta.pubkey))));
  const preInstructions = setup.instructions.filter(instruction => !initBinArrayInstructions.includes(instruction));
  const rentalText = text(simulation.rentalCostLamports);
  if ((typeof simulation.rentalCostLamports !== 'bigint' && typeof simulation.rentalCostLamports !== 'string' &&
      !BN.isBN(simulation.rentalCostLamports)) || !/^-?\d+$/.test(rentalText)) throw new Error('Invalid native rebalance allocation rent.');
  const positionRent = BigInt(rentalText);
  return { initBinArrayInstructions,
    rebalancePositionInstruction: [...preInstructions, ...ata.instructions, core.instruction, ...(ata.close ? [ata.close] : [])],
    estimatedRentLamports: setup.estimatedRentLamports + ata.estimatedRentLamports + (positionRent > 0n ? positionRent : 0n) };
}
