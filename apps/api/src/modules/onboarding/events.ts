import { offerEvents } from './offer-events.js';
import { providerEvents } from './provider-events.js';

/** Event types this module records. Payloads: ids, enums, numbers, booleans and dates. */
export const events = { ...offerEvents, ...providerEvents };
