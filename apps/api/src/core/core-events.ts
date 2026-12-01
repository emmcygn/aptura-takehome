import { FILE_KINDS, STEP_KINDS, USER_ROLES } from '@aptura/db/enums';
import { defineEvents } from './registry/define-events.js';
import { f } from './registry/fields.js';

/** Events recorded by the foundation itself, and the ones strands share. */
export const coreEvents = defineEvents({
  'user.registered': { subjectType: 'user', payload: { role: f.enum(USER_ROLES) } },
  'user.signed_in': { subjectType: 'user', payload: { sessionId: f.id() } },
  'user.signed_out': { subjectType: 'user', payload: { sessionId: f.id() } },

  'file.upload_requested': { subjectType: 'file', payload: { kind: f.enum(FILE_KINDS) } },
  'file.uploaded': { subjectType: 'file', payload: { kind: f.enum(FILE_KINDS) } },
  'file.viewed': { subjectType: 'file', payload: { fileId: f.id(), purpose: f.enum(FILE_KINDS) } },

  /** How a step runner reports its result. The stub writes it through `completeStubStep`. */
  'step.completed': {
    subjectType: 'application_step',
    payload: {
      applicationId: f.id(),
      kind: f.enum(STEP_KINDS),
      passed: f.boolean(),
      score: f.nullable(f.number()),
    },
  },
});
