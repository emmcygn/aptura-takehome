export interface EstimateInput {
  rateMinor: number | null;
  rateUnit: string | null;
  expectedUnits: number | null;
  weeklyHoursAvailable: number | null;
  projectEndsOn: string | null;
  now?: Date;
}

/** The final-demo earnings estimate for one job, in minor currency units. */
export function estimateJobMinor(input: EstimateInput): number | null {
  if (input.rateMinor === null) return null;
  let units = input.expectedUnits;
  if (units === null) {
    if (input.rateUnit !== 'hour') return null;
    const hours = Math.min(input.weeklyHoursAvailable ?? 10, 40);
    const now = input.now ?? new Date();
    const weeksLeft =
      input.projectEndsOn === null
        ? 2
        : Math.max(
            0,
            Math.ceil(
              (new Date(`${input.projectEndsOn}T23:59:59.999Z`).getTime() - now.getTime()) /
                (7 * 24 * 60 * 60 * 1000),
            ),
          );
    units = hours * Math.min(weeksLeft, 2);
  }
  return Math.trunc(input.rateMinor * units);
}
