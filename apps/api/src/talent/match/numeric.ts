/**
 * A part's maximum to one decimal place, for display only. Points are shared
 * out in tenths, so a part can round up. It must never look like more than 100%.
 */
export function shownMaximum(maximum: number, points: number): number {
  return Math.max(Math.round(maximum * 10) / 10, points);
}

export function checkNumber(value: number, min: number, max: number, integer = false): void {
  if (
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isInteger(value))
  ) {
    throw new RangeError('Match input number is out of range');
  }
}
