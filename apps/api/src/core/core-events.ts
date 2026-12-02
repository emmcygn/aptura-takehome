import { FILE_KINDS, USER_ROLES } from '@aptura/db/enums';
import { PRIVACY_VERSIONS, TERMS_VERSIONS } from '@aptura/domain';
import { defineEvents } from './registry/define-events.js';
import { f } from './registry/fields.js';

export const FILE_VIEW_PURPOSES = [
  'self_service',
  'document_review',
  'application_review',
  'cv_original',
  'cv_text',
  'assessment_review',
  'identity_review',
  'contract_review',
] as const;
export type FileViewPurpose = (typeof FILE_VIEW_PURPOSES)[number];

/** Events recorded by the foundation itself, and the ones strands share. */
export const coreEvents = defineEvents({
  // The two versions are the legal wording shown at sign-up. Older events and seeds have none.
  'user.registered': {
    subjectType: 'user',
    payload: {
      role: f.enum(USER_ROLES),
      termsVersion: f.optional(f.enum(TERMS_VERSIONS)),
      privacyVersion: f.optional(f.enum(PRIVACY_VERSIONS)),
    },
  },
  'user.signed_in': { subjectType: 'user', payload: { sessionId: f.id() } },
  'user.signed_out': { subjectType: 'user', payload: { sessionId: f.id() } },

  'file.upload_requested': { subjectType: 'file', payload: { kind: f.enum(FILE_KINDS) } },
  'file.uploaded': { subjectType: 'file', payload: { kind: f.enum(FILE_KINDS) } },
  'file.viewed': {
    subjectType: 'file',
    payload: { fileId: f.id(), purpose: f.enum(FILE_VIEW_PURPOSES) },
  },
});
