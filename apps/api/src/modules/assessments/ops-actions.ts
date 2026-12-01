import { createHash } from 'node:crypto';
import { assessmentClock, grantAssessmentAttempt } from '@aptura/db';
import { z } from 'zod';
import type { AssessmentAccess, AttemptOpsActions } from '../../contracts/attempts.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { lockTestStepParents, readTestSteps } from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { currentPassBlock } from './progress.js';

export function createAttemptOpsActions(access: AssessmentAccess): AttemptOpsActions {
  return {
    end() {
      return Promise.reject(
        new AppError({
          code: 'SERVICE_UNAVAILABLE',
          reason: 'attempt_action_unavailable',
          message: 'Ending an attempt through ops is unavailable.',
        }),
      );
    },
    grant(db, input) {
      const { expertId, actorId, target, requestId, reason } = input;
      return retryableTransaction(db, async (tx) => {
        if (
          !z.uuid().safeParse(expertId).success ||
          !z.uuid().safeParse(actorId).success ||
          !z.uuid().safeParse(requestId).success ||
          typeof reason !== 'string'
        ) {
          return { status: 'refused', reason: 'invalid_input' };
        }
        if (target.kind !== 'application_step') {
          return { status: 'refused', reason: 'consent_required' };
        }
        if (!z.uuid().safeParse(target.applicationStepId).success) {
          return { status: 'refused', reason: 'invalid_input' };
        }
        const stepId = target.applicationStepId.toLowerCase();
        const [step] = await readTestSteps(tx, expertId, { stepId });
        if (step?.assessmentId == null) return { status: 'refused', reason: 'not_found' };
        const assessmentId = step.assessmentId;
        const inputHash = createHash('sha256')
          .update(JSON.stringify([stepId, reason]))
          .digest('hex');
        const result = await grantAssessmentAttempt(
          tx,
          {
            expertId,
            actorId,
            assessmentId,
            requestId,
            reason,
            inputHash,
          },
          async () => {
            await lockTestStepParents(tx, expertId, [step], { assessmentIds: [assessmentId] });
            const asOf = await assessmentClock(tx);
            const check = await access.assertCanStart(tx, {
              expertId,
              target: { kind: 'application_step', applicationStepId: stepId },
              asOf,
            });
            if (!check.ok) return check.reason;
            if (check.binding.assessmentId !== assessmentId) return 'requirement_changed';
            return currentPassBlock(tx, expertId, check.binding, asOf);
          },
        );
        if (result.status !== 'granted') return result;
        if (result.created === true)
          await recordModuleEvent(tx, events, {
            actor: { id: actorId, role: 'ops' },
            expertId,
            type: 'assessment_attempt.granted',
            subjectType: 'assessment',
            subjectId: assessmentId,
            payload: { assessmentId },
          });
        return { status: result.status, grantId: result.grantId, remaining: result.remaining };
      });
    },
  };
}
