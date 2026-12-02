import { router } from '../../trpc.js';
import { listingProcedures } from './listing-procedures.js';
import { opsJobProcedures } from './ops-procedures.js';

/** Strand 1: job listings. */
export const jobsRouter = router({ ...listingProcedures, ...opsJobProcedures });
