import { assignmentEvents } from './assignment-events.js';
import { consentEvents } from './consent-events.js';

/** Event types this module records. Payloads: ids, enums, numbers, booleans and dates. */
export const events = { ...assignmentEvents, ...consentEvents };
