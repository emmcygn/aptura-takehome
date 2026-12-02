import { jobListingDetails, type Db, type Job, type Tx } from '@aptura/db';
import type { JobPay } from '@aptura/domain';
import { eq } from 'drizzle-orm';

/** The listing's whole pay, or null if it shows none. The database keeps the four columns together. */
export function jobPay(
  job: Pick<Job, 'rateMinMinor' | 'rateMaxMinor' | 'rateCurrency' | 'rateUnit'>,
): JobPay | null {
  const { rateMinMinor, rateMaxMinor, rateCurrency: currency, rateUnit } = job;
  if (currency === null || rateUnit === null) return null;
  if (rateMinMinor !== null) {
    return { currency, rateUnit, minMinor: rateMinMinor, maxMinor: rateMaxMinor };
  }
  return rateMaxMinor === null
    ? null
    : { currency, rateUnit, minMinor: null, maxMinor: rateMaxMinor };
}

/**
 * What a listing says beyond its `jobs` row. Without a saved row, it is on
 * revision 1 and has no requirements. For a write that relies on the revision,
 * hold the job `FOR SHARE` or stronger. Every edit locks the job.
 */
export async function readListingDetails(
  tx: Db | Tx,
  jobId: string,
): Promise<{ revision: number; requirements: readonly string[] }> {
  const [saved] = await tx
    .select({
      revision: jobListingDetails.revision,
      requirements: jobListingDetails.requirements,
    })
    .from(jobListingDetails)
    .where(eq(jobListingDetails.jobId, jobId));
  return saved ?? { revision: 1, requirements: [] };
}
