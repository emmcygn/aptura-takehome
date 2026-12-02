/**
 * Whether the Start page lets someone ask for extra time. On (compliance C8): a timed quiz offers
 * "Ask for extra time", which saves a request and alerts ops (`assessments.extraTime.request`).
 * Asking never grants time; a person sets it up. Tests can still replace it with a mock.
 */
export const EXTRA_TIME_OPEN: boolean = true;
