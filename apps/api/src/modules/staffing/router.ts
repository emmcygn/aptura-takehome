import { router } from '../../trpc.js';
import { assignmentProcedures } from './assignment-procedures.js';
import { consentProcedures } from './consent-procedures.js';

/** Strand 1: project assignments. */
export const staffingRouter = router({ ...assignmentProcedures, ...consentProcedures });
