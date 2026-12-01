import type { Tx, UserRole } from '@aptura/db';
import {
  payloadSchema,
  type PayloadFields,
  type PayloadInput,
  type PayloadOutput,
  type PayloadSchema,
} from './fields.js';
import { DOTTED_NAME } from './merge.js';

export interface VerifiedEventSubject {
  type: string;
  subjectId: string;
  subjectType: string;
  expertId?: string;
  actor: { id: string; role: UserRole } | null;
}

export type EventSubjectCheck<Payload = Record<string, unknown>> = (
  tx: Tx,
  event: VerifiedEventSubject,
  payload: Payload,
) => Promise<boolean>;

export interface EventSpec {
  /** What the event is about, e.g. `application`. */
  subjectType: string | readonly [string, ...string[]];
  payload: PayloadFields;
}

type SubjectOf<T> = T extends readonly string[] ? T[number] : T;

export interface EventDefinition<Spec extends EventSpec = EventSpec> {
  readonly subjectType: SubjectOf<Spec['subjectType']>;
  readonly subjectTypes: readonly SubjectOf<Spec['subjectType']>[];
  readonly schema: PayloadSchema;
  readonly check?: EventSubjectCheck;
  /** Type-only: carries the payload's type to `recordEvent`. */
  readonly input?: PayloadInput<Spec['payload']>;
  /** Type-only: what `readEvent` returns. */
  readonly output?: PayloadOutput<Spec['payload']>;
}

/**
 * Declares a module's event types, as `<entity>.<past_tense_verb>`:
 *
 *     export const events = defineEvents({
 *       'offer.sent': { subjectType: 'offer', payload: { projectId: f.id() } },
 *     });
 */
export function defineEvents<const Specs extends Record<string, EventSpec>>(
  specs: Specs,
): { readonly [Type in keyof Specs]: EventDefinition<Specs[Type]> } {
  const definitions: Record<string, EventDefinition> = {};
  for (const [type, spec] of Object.entries(specs)) {
    if (!DOTTED_NAME.test(type)) {
      throw new Error(`event type "${type}" must look like entity.past_tense_verb`);
    }
    const subjectTypes =
      typeof spec.subjectType === 'string' ? [spec.subjectType] : [...spec.subjectType];
    const [subjectType] = subjectTypes;
    if (
      subjectType === undefined ||
      subjectTypes.some((subject) => !/^[a-z][a-z0-9_]*$/.test(subject)) ||
      new Set(subjectTypes).size !== subjectTypes.length
    ) {
      throw new Error(`${type}: subjectType must contain distinct lower-case identifiers`);
    }
    definitions[type] = {
      subjectType,
      subjectTypes: Object.freeze(subjectTypes),
      schema: payloadSchema(type, spec.payload),
    };
  }
  return definitions as { [Type in keyof Specs]: EventDefinition<Specs[Type]> };
}

/** Each owner checks its own saved subject using a typed, DB-only callback. */
export function withEventChecks<const Definitions extends Record<string, EventDefinition>>(
  definitions: Definitions,
  checks: {
    [Name in keyof Definitions]: EventSubjectCheck<NonNullable<Definitions[Name]['output']>>;
  },
): Definitions {
  return Object.fromEntries(
    Object.entries(definitions).map(([name, definition]) => [
      name,
      Object.freeze({ ...definition, check: checks[name] }),
    ]),
  ) as Definitions;
}
