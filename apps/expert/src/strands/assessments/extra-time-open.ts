/**
 * Whether the Start page lets someone ask for extra time. It stays off until extra-time requests,
 * ops decisions, the grant lock and the request-ID problem (a lost reply, then a final error, then
 * a second request) have all been reviewed. Nothing a person does turns it on: it is not read
 * from the environment, the shared code or an API field. Tests replace it with a mock to check
 * what the page does when it is on. The request code stays, and is not called while this is off.
 */
export const EXTRA_TIME_OPEN: boolean = false;
