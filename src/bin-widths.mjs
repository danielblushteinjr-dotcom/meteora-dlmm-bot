/** User-selectable normal range widths; widths above five advance in steps of five. */
export const NORMAL_BIN_WIDTHS = Object.freeze([1, 2, 3, 4, 5, ...Array.from({ length: 19 }, (_, index) => 10 + index * 5)]);
export const isBinWidth = value => Number.isSafeInteger(value) && NORMAL_BIN_WIDTHS.includes(value);
export function assertBinWidth(value) {
  if (!isBinWidth(value)) throw new RangeError('Choose 1 through 5 bins, or a multiple of five from 10 through 100 bins.');
  return value;
}
