import { defineEvents } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

/** Event types this module records. Payloads: ids, enums, numbers, booleans and dates. */
export const events = defineEvents({
  'profile.parsed': { subjectType: 'expert_profile', payload: { fileId: f.id() } },
});
