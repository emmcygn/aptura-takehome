import { eventRegistry } from '../../registry.js';
import type { Tx } from '@aptura/db';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { recordEvent } from '../events/record-event.js';
import { defineEvents } from './define-events.js';
import { defineJobs } from './define-jobs.js';
import { f, parsePayload, payloadSchema, type PayloadField, type PayloadInput } from './fields.js';
import { mergeUnique } from './merge.js';

const ID = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';

describe('payload fields', () => {
  const fields = {
    fileId: f.id(),
    status: f.enum(['passed', 'failed']),
    score: f.number(),
    carriedOver: f.boolean(),
    decidedAt: f.date(),
    noteId: f.optional(f.id()),
    reviewerId: f.nullable(f.id()),
  };
  const schema = payloadSchema('test', fields);
  const valid = {
    fileId: ID,
    status: 'passed',
    score: 87.5,
    carriedOver: false,
    decidedAt: new Date('2026-12-01T10:00:00Z'),
    reviewerId: null,
  };
  const parse = (change: Record<string, unknown>) =>
    parsePayload('test', schema, { ...valid, ...change });

  it('accepts ids, enums, numbers, booleans and dates, and stores dates as text', () => {
    expect(parse({})).toEqual({ ...valid, decidedAt: '2026-12-01T10:00:00.000Z' });
    expect(parse({ decidedAt: '2026-12-01' }).decidedAt).toBe('2026-12-01');
  });

  it.each([
    ['a name in an id', { fileId: 'Ines Castillo' }],
    ['a value outside the enum', { status: 'Ines Castillo' }],
    ['text in a number', { score: '87' }],
    ['a number too large to be a count or an amount', { score: 447_700_900_123 }],
    ['text in a date', { decidedAt: 'last Tuesday' }],
    ['text in an optional field', { noteId: 'she seemed nervous' }],
    ['a nested object', { reviewerId: { name: 'Olivia' } }],
  ])('rejects %s', (_name, change) => {
    expect(() => parse(change)).toThrow(/invalid payload/);
  });

  it('rejects fields that were not declared', () => {
    expect(() => parse({ email: 'ines@example.com' })).toThrow(/1 unknown field/);
  });

  it('never repeats a rejected value or an unknown field name in the error', () => {
    let message = '';
    try {
      parse({ fileId: 'Ines Castillo', 'ines@example.com': true });
    } catch (error) {
      message = String(error);
    }

    expect(message).toContain('fileId');
    expect(message).not.toMatch(/Ines|castillo|example\.com/i);
  });

  it('infers the payload type', () => {
    expectTypeOf<PayloadInput<typeof fields>['status']>().toEqualTypeOf<'passed' | 'failed'>();
    expectTypeOf<PayloadInput<typeof fields>['decidedAt']>().toEqualTypeOf<Date | string>();
    expectTypeOf<PayloadInput<typeof fields>['reviewerId']>().toEqualTypeOf<string | null>();
    expectTypeOf<{ noteId?: string }>().toExtend<Pick<PayloadInput<typeof fields>, 'noteId'>>();
  });
});

describe('lists of fixed values', () => {
  const schema = payloadSchema('test', { changed: f.enumList(['title', 'pay']) });
  const parse = (changed: unknown) => parsePayload('test', schema, { changed });

  it('accepts each value once', () => {
    expect(parse(['pay'])).toEqual({ changed: ['pay'] });
    expect(parse(['title', 'pay'])).toEqual({ changed: ['title', 'pay'] });
  });

  it.each([
    ['an empty list', []],
    ['a repeated value', ['pay', 'pay']],
    ['a value outside the list', ['Ines Castillo']],
    ['a single value', 'pay'],
    ['null', null],
  ])('rejects %s', (_name, changed) => {
    expect(() => parse(changed)).toThrow(/invalid payload/);
  });

  it('only allows lower-case identifiers', () => {
    expect(() => f.enumList(['Not enough experience'])).toThrow(/lower-case identifier/);
  });
});

describe('listing pay', () => {
  const schema = payloadSchema('test', { pay: f.nullable(f.jobPay()) });
  const parse = (pay: unknown) => parsePayload('test', schema, { pay });
  const single = { currency: 'GBP', rateUnit: 'task', minMinor: 4550, maxMinor: null };

  it.each([
    ['no pay', null],
    ['a minimum', single],
    ['a range per hour', { ...single, rateUnit: 'hour', maxMinor: 9000 }],
    ['a maximum per case', { ...single, rateUnit: 'case', minMinor: null, maxMinor: 140_000 }],
  ])('accepts %s', (_name, pay) => {
    expect(parse(pay)).toEqual({ pay });
  });

  it.each([
    ['no unit', { currency: 'GBP', minMinor: 4550, maxMinor: null }],
    ['no currency', { rateUnit: 'task', minMinor: 4550, maxMinor: null }],
    ['a missing maximum field', { currency: 'GBP', rateUnit: 'task', minMinor: 4550 }],
    ['no amounts', { ...single, minMinor: null }],
    ['an offer-only unit', { ...single, rateUnit: 'day' }],
    ['a lower-case currency', { ...single, currency: 'gbp' }],
    ['an unsupported currency', { ...single, currency: 'ZZZ' }],
    ['text as a currency', { ...single, currency: 'Ines Castillo' }],
    ['a negative amount', { ...single, minMinor: -1 }],
    ['part of a minor unit', { ...single, minMinor: 45.5 }],
    ['an amount too large for its column', { ...single, minMinor: 2_147_483_648 }],
    ['a maximum below the minimum', { ...single, maxMinor: 1 }],
    ['an offer amount', { ...single, rateMinor: 4550 }],
    ['an extra field', { ...single, note: 'she seemed nervous' }],
  ])('rejects %s', (_name, pay) => {
    expect(() => parse(pay)).toThrow(/invalid payload/);
  });
});

describe('a module cannot register a free-text field', () => {
  it('rejects a plain zod string, in types and at run time', () => {
    expect(() =>
      defineEvents({
        'application.declined': {
          subjectType: 'application',
          // @ts-expect-error a zod schema is not a payload field
          payload: { reason: z.string() },
        },
      }),
    ).toThrow(/application\.declined: field "reason" is not allowed/);

    expect(() =>
      defineJobs({
        // @ts-expect-error a zod schema is not a payload field
        'email.send': { address: z.string() },
      }),
    ).toThrow(/email\.send: field "address" is not allowed/);
  });

  it('rejects a look-alike field even when the types are forced', () => {
    const forged = { schema: z.string() } as unknown as PayloadField<string>;

    expect(() => payloadSchema('forged', { reason: forged })).toThrow(/"reason" is not allowed/);
    expect(() => f.optional(forged)).toThrow(/must be made with `f`/);
    expect(() => f.nullable(forged)).toThrow(/must be made with `f`/);
  });

  it('rejects changing an approved field into a text field afterwards', () => {
    const field = f.id() as { schema: unknown };

    expect(() => {
      field.schema = z.string();
    }).toThrow(TypeError);
  });

  it('rejects enum values that are sentences', () => {
    expect(() => f.enum(['Not enough experience'])).toThrow(/lower-case identifier/);
  });
});

describe('definitions', () => {
  it('rejects names the database would refuse', () => {
    expect(() => defineEvents({ Declined: { subjectType: 'application', payload: {} } })).toThrow(
      /Declined/,
    );
    expect(() =>
      defineEvents({ 'application.declined': { subjectType: 'An application', payload: {} } }),
    ).toThrow(/subjectType/);
    expect(() => defineJobs({ parse: {} })).toThrow(/parse/);
  });

  it('refuses two modules that define the same name', () => {
    expect(() =>
      mergeUnique('event type', [{ 'a.done': 1 }, { 'b.done': 2 }, { 'a.done': 3 }]),
    ).toThrow(/event type "a\.done" is defined twice/);
  });
});

it('distinguishes an omitted payload from explicit null', () => {
  const schema = payloadSchema('test', {});
  expect(parsePayload('test', schema, undefined)).toEqual({});
  expect(() => parsePayload('test', schema, null)).toThrow(/invalid payload/);
});

it('rejects an oversized otherwise-valid flat payload', () => {
  const fields = Object.fromEntries(
    Array.from({ length: 300 }, (_, index) => [`row${index}`, f.id()]),
  );
  const payload = Object.fromEntries(Object.keys(fields).map((key) => [key, ID]));
  expect(() => parsePayload('test', payloadSchema('test', fields), payload)).toThrow(
    /exceeds 8192 bytes/,
  );
});

it('accepts every route purpose in the file view audit contract', () => {
  const schema = eventRegistry.get('file.viewed')?.schema;
  for (const purpose of [
    'self_service',
    'document_review',
    'application_review',
    'cv_original',
    'cv_text',
    'assessment_review',
    'identity_review',
    'contract_review',
  ]) {
    expect(schema?.safeParse({ fileId: ID, purpose }).success, purpose).toBe(true);
  }
  expect(schema?.safeParse({ fileId: ID, purpose: 'cv' }).success).toBe(false);
});

it('registers a single event payload for two distinct subject types', () => {
  const { 'step.completed': definition } = defineEvents({
    'step.completed': {
      subjectType: ['application_step', 'project'],
      payload: { attemptId: f.id() },
    },
  });
  expect(definition.subjectTypes).toEqual(['application_step', 'project']);
  expectTypeOf<typeof definition.subjectType>().toEqualTypeOf<'application_step' | 'project'>();
  expect(parsePayload('step.completed', definition.schema, { attemptId: ID })).toEqual({
    attemptId: ID,
  });
  expect(() =>
    defineEvents({
      'step.completed': { subjectType: ['project', 'project'], payload: {} },
    }),
  ).toThrow(/subjectType/);
});

it('validates the payload of a project-subject step event at the writer boundary', async () => {
  // The invalid payload must be rejected before the writer touches the transaction.
  await expect(
    recordEvent({} as Tx, {
      actor: null,
      type: 'step.reopened',
      subjectType: 'project',
      subjectId: ID,
      payload: { stepKind: 'project_test', attemptId: 'invalid', cause: 'attempt_voided' },
    }),
  ).rejects.toThrow(/attemptId/);
});
