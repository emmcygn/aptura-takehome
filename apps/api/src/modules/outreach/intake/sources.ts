import { INTAKE_SOURCES, type IntakeSource } from '@aptura/db';
import type { IntakeAdapter } from './adapter.js';
import { agentBatchAdapter } from './adapters/agent-batch.js';
import { csvAdapter } from './adapters/csv.js';
import { linkedinExportAdapter } from './adapters/linkedin-export.js';
import { referralFormAdapter } from './adapters/referral-form.js';
import { webhookAdapter } from './adapters/webhook.js';

/** Every source the gateway accepts. Adding a source: one adapter file plus one line here. */
export const ADAPTERS = {
  csv: csvAdapter,
  agent_batch: agentBatchAdapter,
  webhook: webhookAdapter,
  referral_form: referralFormAdapter,
  linkedin_export: linkedinExportAdapter,
} as const satisfies Record<IntakeSource, IntakeAdapter>;

export function adapterFor(source: IntakeSource): IntakeAdapter {
  return ADAPTERS[source];
}

export function isIntakeSource(value: string): value is IntakeSource {
  return (INTAKE_SOURCES as readonly string[]).includes(value);
}
