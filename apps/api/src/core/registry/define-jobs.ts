import {
  payloadSchema,
  type PayloadFields,
  type PayloadInput,
  type PayloadOutput,
  type PayloadSchema,
} from './fields.js';
import { DOTTED_NAME } from './merge.js';

export interface JobDefinition<Fields extends PayloadFields = PayloadFields> {
  readonly schema: PayloadSchema;
  /** Type-only: what `enqueueInTx` takes. */
  readonly input?: PayloadInput<Fields>;
  /** Type-only: what the handler gets. */
  readonly output?: PayloadOutput<Fields>;
}

/**
 * Declares the background jobs a module handles, as `<entity>.<verb>`:
 *
 *     export const jobs = defineJobs({ 'offer.expire': { offerId: f.id() } });
 *
 * The code that runs them goes in the module's `handlers.ts`.
 */
export function defineJobs<const Specs extends Record<string, PayloadFields>>(
  specs: Specs,
): { readonly [Name in keyof Specs]: JobDefinition<Specs[Name]> } {
  const definitions: Record<string, JobDefinition> = {};
  for (const [name, fields] of Object.entries(specs)) {
    if (!DOTTED_NAME.test(name)) throw new Error(`job name "${name}" must look like entity.verb`);
    definitions[name] = { schema: payloadSchema(name, fields) };
  }
  return definitions as { [Name in keyof Specs]: JobDefinition<Specs[Name]> };
}
