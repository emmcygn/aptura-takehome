import { router } from '../../trpc.js';
import { applyProcedures } from './apply-procedures.js';
import { reviewProcedures } from './review-procedures.js';

/** Strand 1: applications and the step engine. */
export const applicationsRouter = router({ ...applyProcedures, ...reviewProcedures });
