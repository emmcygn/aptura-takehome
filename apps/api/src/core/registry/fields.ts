import { JOB_RATE_UNITS } from '@aptura/db/enums';
import { formatPay } from '@aptura/domain';
import { z } from 'zod';

/*
 * The only values an event or a job payload may hold: ids, enums, lists of
 * enums, numbers, booleans, dates and a listing's advertised pay. Events can never be changed or erased, and job payloads
 * are copied into queues and dead-letter queues, so neither may carry personal
 * data. There is deliberately no text field. Put free text in an erasable
 * column and let the payload hold that row's id.
 */

declare const fieldBrand: unique symbol;

/** A payload field made by `f`. Nothing else can make one. */
export interface PayloadField<Output = unknown, Input = Output> {
  readonly schema: z.ZodType<Output, Input>;
  /** Type-only: stops a look-alike object from passing as a field. */
  readonly [fieldBrand]: true;
}

/** Every field `f` made. Checked when a payload is registered, so a cast does not help. */
const approved = new WeakSet<object>();

function makeField<Output, Input>(schema: z.ZodType<Output, Input>): PayloadField<Output, Input> {
  const field = Object.freeze({ schema }) as PayloadField<Output, Input>;
  approved.add(field);
  return field;
}

const ENUM_VALUE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_NUMBER = 2_147_483_647;

const isoDate = z.union([
  z.date().transform((date) => date.toISOString()),
  z.iso.datetime({ offset: true }),
  z.iso.date(),
]);

function checkEnumValues(values: readonly string[]): void {
  const bad = values.find((value) => !ENUM_VALUE.test(value));
  if (bad !== undefined) {
    throw new Error(`enum value "${bad}" must be a lower-case identifier`);
  }
}

const amount = z.int().min(0).max(MAX_NUMBER);
const payBase = {
  currency: z.string().regex(/^[A-Z]{3}$/),
  rateUnit: z.enum(JOB_RATE_UNITS),
};
const jobPay = z
  .union([
    z.strictObject({ ...payBase, minMinor: amount, maxMinor: amount.nullable() }),
    z.strictObject({ ...payBase, minMinor: z.null(), maxMinor: amount }),
  ])
  .refine((pay) => {
    try {
      // The shared formatter knows which currencies and ranges are valid.
      formatPay(pay);
      return true;
    } catch {
      return false;
    }
  });

export const f = {
  /** A UUID. */
  id: () => makeField(z.uuid()),
  /** One of a fixed list of lower-case identifiers, e.g. a status. */
  enum: <const T extends readonly [string, ...string[]]>(
    values: T & (string extends T[number] ? never : unknown),
  ) => {
    checkEnumValues(values);
    return makeField<T[number], T[number]>(z.enum(values));
  },
  /** One or more values from a fixed list, each at most once, e.g. which fields changed. */
  enumList: <const T extends readonly [string, ...string[]]>(
    values: T & (string extends T[number] ? never : unknown),
  ) => {
    checkEnumValues(values);
    return makeField<T[number][], T[number][]>(
      z
        .array(z.enum(values))
        .min(1)
        .refine((items) => new Set(items).size === items.length),
    );
  },
  /**
   * The pay a job advertises, always as one complete value. Never use it for
   * the pay in someone's offer: that is personal, and events cannot be erased.
   */
  jobPay: () => makeField(jobPay),
  /** A finite number that fits a 32-bit integer column. */
  number: () => makeField(z.number().min(-MAX_NUMBER).max(MAX_NUMBER)),
  boolean: () => makeField(z.boolean()),
  /** A date or a time: a `Date`, or an ISO 8601 string. Stored as a string. */
  date: () => makeField<string, Date | string>(isoDate),
  nullable: <Output, Input>(field: PayloadField<Output, Input>) =>
    makeField(assertApproved(field).schema.nullable()),
  optional: <Output, Input>(field: PayloadField<Output, Input>) =>
    makeField(assertApproved(field).schema.optional()),
};

export type PayloadFields = Readonly<Record<string, PayloadField>>;

type OptionalKeys<F extends PayloadFields, Side extends 'input' | 'output'> = {
  [K in keyof F]: undefined extends FieldValue<F[K], Side> ? K : never;
}[keyof F];

type FieldValue<T, Side extends 'input' | 'output'> =
  T extends PayloadField<infer Output, infer Input>
    ? Side extends 'input'
      ? Input
      : Output
    : never;

type Payload<F extends PayloadFields, Side extends 'input' | 'output'> = {
  [K in Exclude<keyof F, OptionalKeys<F, Side>>]: FieldValue<F[K], Side>;
} & { [K in OptionalKeys<F, Side>]?: FieldValue<F[K], Side> };

/** What a caller passes. */
export type PayloadInput<F extends PayloadFields> = Payload<F, 'input'>;
/** What is stored and what a reader gets back. */
export type PayloadOutput<F extends PayloadFields> = Payload<F, 'output'>;

export type PayloadSchema = z.ZodType<Record<string, unknown>>;

function assertApproved<T extends PayloadField>(field: T): T {
  if (typeof field !== 'object' || field === null || !approved.has(field)) {
    throw new Error('payload fields must be made with `f` (id, enum, number, boolean or date)');
  }
  return field;
}

/** Builds the strict schema of a payload. Throws unless every field came from `f`. */
export function payloadSchema(owner: string, fields: PayloadFields): PayloadSchema {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, field] of Object.entries(fields)) {
    try {
      shape[name] = assertApproved(field).schema;
    } catch (error) {
      throw new Error(`${owner}: field "${name}" is not allowed`, { cause: error });
    }
  }
  return z.strictObject(shape);
}

/**
 * Parses a payload. The error lists field names and rules, never values: it
 * may be logged, and a rejected value may be exactly the personal data this
 * check exists to keep out.
 */
export function parsePayload(
  owner: string,
  schema: PayloadSchema,
  payload: unknown,
): Record<string, unknown> {
  const result = schema.safeParse(payload === undefined ? {} : payload);
  if (result.success) {
    if (Buffer.byteLength(JSON.stringify(result.data)) > 8192) {
      throw new InvalidPayloadError(`${owner}: payload exceeds 8192 bytes`);
    }
    return result.data;
  }
  const problems = result.error.issues.map((issue) =>
    issue.code === 'unrecognized_keys'
      ? `${issue.keys.length} unknown field(s)`
      : `${issue.path.join('.') || '(payload)'}: ${issue.code}`,
  );
  throw new InvalidPayloadError(`${owner}: invalid payload (${problems.join('; ')})`);
}

export class InvalidPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPayloadError';
  }
}
