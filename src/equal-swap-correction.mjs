const U64_MAX = (1n << 64n) - 1n;
const wait = message => Object.assign(new Error(message), { code: 'EQUAL_WAIT' });
const amount = (value, label) => {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) throw new TypeError(`${label} must be a u64 BigInt.`);
  return value;
};

function sample(value, label, maximumInputRaw) {
  if (!value || typeof value !== 'object') throw new TypeError(`${label} correction sample is required.`);
  amount(value.inputRaw, `${label} input`);
  if (value.inputRaw === 0n || value.inputRaw > maximumInputRaw || typeof value.residualNumerator !== 'bigint' ||
      typeof value.residualDenominator !== 'bigint' || value.residualDenominator <= 0n ||
      !Number.isSafeInteger(value.activeBin) || !Number.isSafeInteger(value.epoch) || value.epoch < 0) {
    throw new TypeError(`${label} correction sample has invalid owned-input or rational bounds.`);
  }
  return value;
}

/**
 * Correct an owned-credit swap using actual post-swap funding observations.
 * A positive residual asks for more input; a negative residual asks for less.
 * Numerators and denominators stay exact so token decimals cannot erase a
 * small deficit before the caller quotes and simulates the next candidate.
 */
export function nextEqualSwapInput({ current, previous = null, maximumInputRaw }) {
  amount(maximumInputRaw, 'Maximum owned input');
  if (maximumInputRaw === 0n) throw new RangeError('A swap correction requires positive owned input.');
  sample(current, 'Current', maximumInputRaw);
  if (previous !== null && previous !== undefined) sample(previous, 'Previous', maximumInputRaw);
  const direction = current.residualNumerator > 0n ? 1n : current.residualNumerator < 0n ? -1n : 0n;
  if (direction === 0n) throw wait('The equal-value residual is already zero; another swap input is not justified.');
  const compatible = previous && previous.activeBin === current.activeBin && previous.epoch === current.epoch;
  const distance = compatible ? current.inputRaw - previous.inputRaw : 0n;
  const slopeNumerator = compatible ? current.residualNumerator * previous.residualDenominator -
    previous.residualNumerator * current.residualDenominator : 0n;
  const monotone = compatible && distance !== 0n && slopeNumerator * distance < 0n;
  const crossed = monotone && previous.residualNumerator !== 0n &&
    (previous.residualNumerator > 0n) !== (current.residualNumerator > 0n);
  const lower = crossed ? (previous.inputRaw < current.inputRaw ? previous.inputRaw : current.inputRaw) : null;
  const upper = crossed ? (previous.inputRaw > current.inputRaw ? previous.inputRaw : current.inputRaw) : null;
  if (crossed && upper - lower <= 1n) throw wait('Adjacent owned swap inputs bracket the equal-value target; no untested raw input remains.');
  const usable = input => input >= 1n && input <= maximumInputRaw && (input - current.inputRaw) * direction > 0n &&
    (!crossed || input > lower && input < upper);
  if (monotone) {
    const inputRaw = current.inputRaw - current.residualNumerator * previous.residualDenominator * distance / slopeNumerator;
    if (usable(inputRaw)) return { inputRaw, method: 'secant' };
  }
  if (crossed) {
    const inputRaw = (lower + upper) >> 1n;
    if (usable(inputRaw)) return { inputRaw, method: 'bisection' };
    throw wait('The equal-value correction cannot progress inside its verified raw-input bracket.');
  }
  let delta = current.residualNumerator / current.residualDenominator;
  const method = delta === 0n ? 'unit' : 'newton';
  if (delta === 0n) delta = direction;
  const unbounded = current.inputRaw + delta;
  const inputRaw = unbounded < 1n ? 1n : unbounded > maximumInputRaw ? maximumInputRaw : unbounded;
  if (!usable(inputRaw)) throw wait('No further equal-value correction fits within this position’s owned swap input.');
  return { inputRaw, method, ...(inputRaw !== unbounded ? { bounded: true } : {}) };
}
