/** What one authenticated request with a partner key ended as. Saved on `intake_key.used`. */
export const INTAKE_KEY_USE_OUTCOMES = [
  /** A batch reached the gate (202). Per-record results are on `intake_record.received`. */
  'batch_accepted',
  /** The body or batch shape was refused (400). Nothing reached the gate. */
  'batch_refused',
  /** The key's or the source's rate limit was spent (429). */
  'rate_limited',
  /** A status read for records the partner sent. */
  'status_read',
] as const;
export type IntakeKeyUseOutcome = (typeof INTAKE_KEY_USE_OUTCOMES)[number];
