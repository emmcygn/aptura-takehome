import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  countryCode,
  createdAt,
  currencyCode,
  id,
  identifierName,
  inList,
  jsonObject,
  timestamptz,
} from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';
import { projectAssignments } from './staffing.js';

/*
 * Payouts (the payouts module). We never hold bank details: the payout
 * provider (a Trolley-shaped fake in this version) collects them on its own
 * hosted page. All we keep is the provider's recipient ID, the country and
 * currency, and the last two digits of the account so the expert can tell
 * which account is on file. See docs/payouts.md.
 *
 * Status columns move forward through conditional updates in the module, so
 * there is no `updated_at`; each row keeps the timestamps that matter.
 */

export const PAYOUT_PROVIDERS = ['fake', 'trolley', 'stripe_connect'] as const;
export type PayoutProvider = (typeof PAYOUT_PROVIDERS)[number];

export const PAYOUT_PROFILE_STATUSES = [
  'not_started',
  'pending',
  'ready',
  'needs_attention',
] as const;
export type PayoutProfileStatus = (typeof PAYOUT_PROFILE_STATUSES)[number];

export const EXPERT_INVOICE_STATUSES = ['issued', 'paid', 'void'] as const;
export type ExpertInvoiceStatus = (typeof EXPERT_INVOICE_STATUSES)[number];

export const PAYOUT_STATUSES = ['queued', 'processing', 'paid', 'returned', 'failed'] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export const FAKE_PAYOUT_RECORD_KINDS = ['recipient', 'account', 'invoice', 'payment'] as const;
export type FakePayoutRecordKind = (typeof FAKE_PAYOUT_RECORD_KINDS)[number];

/** How an expert gets paid. One row per expert, created when they first start setup. */
export const payoutProfiles = pgTable(
  'payout_profiles',
  {
    expertUserId: uuid('expert_user_id')
      .primaryKey()
      .references(() => expertProfiles.userId, { onDelete: 'cascade' }),
    provider: text('provider', { enum: PAYOUT_PROVIDERS }).notNull().default('fake'),
    /** The provider's recipient ID (Trolley `R-…`, Stripe `acct_…`, fake `fake-rcp-…`). */
    providerRecipientRef: text('provider_recipient_ref'),
    status: text('status', { enum: PAYOUT_PROFILE_STATUSES }).notNull().default('not_started'),
    country: char('country', { length: 2 }),
    currency: char('currency', { length: 3 }),
    /** Last two digits of the account, as the provider reports them. Never more. */
    accountLast2: char('account_last2', { length: 2 }),
    /** Why the provider needs the expert to act, e.g. `account_returned`. */
    attentionCode: text('attention_code'),
    createdAt: createdAt(),
    statusChangedAt: timestamptz('status_changed_at').notNull().defaultNow(),
  },
  (t) => [
    check('payout_profiles_provider_check', inList('provider', PAYOUT_PROVIDERS)),
    check('payout_profiles_status_check', inList('status', PAYOUT_PROFILE_STATUSES)),
    check('payout_profiles_country_check', countryCode('country')),
    check('payout_profiles_currency_check', currencyCode('currency')),
    check(
      'payout_profiles_last2_check',
      sql`account_last2 IS NULL OR account_last2 ~ '^[0-9]{2}$'`,
    ),
    check(
      'payout_profiles_recipient_ref_check',
      sql`provider_recipient_ref IS NULL OR provider_recipient_ref ~ '^[A-Za-z0-9_-]{3,80}$'`,
    ),
    check(
      'payout_profiles_ready_check',
      sql`status NOT IN ('ready', 'needs_attention') OR (provider_recipient_ref IS NOT NULL AND country IS NOT NULL AND currency IS NOT NULL AND account_last2 IS NOT NULL)`,
    ),
    check(
      'payout_profiles_attention_check',
      sql`(status = 'needs_attention') = (attention_code IS NOT NULL)`,
    ),
    check(
      'payout_profiles_attention_code_check',
      sql`attention_code IS NULL OR ${identifierName('attention_code')}`,
    ),
    uniqueIndex('payout_profiles_recipient_unique')
      .on(t.provider, t.providerRecipientRef)
      .where(sql`provider_recipient_ref IS NOT NULL`),
  ],
);

export type PayoutProfile = typeof payoutProfiles.$inferSelect;

/**
 * Hands out self-billing invoice numbers without gaps: the increment rolls
 * back with the invoice if the transaction fails. One row per year.
 */
export const expertInvoiceCounters = pgTable(
  'expert_invoice_counters',
  {
    year: smallint('year').primaryKey(),
    lastSeq: integer('last_seq').notNull(),
  },
  () => [
    check('expert_invoice_counters_year_check', sql`year BETWEEN 2000 AND 9999`),
    check('expert_invoice_counters_seq_check', sql`last_seq > 0`),
  ],
);

/**
 * A self-billing invoice: we write it on the expert's behalf when ops marks
 * their work complete. One invoice per (assignment, work reference), so a
 * double click or a redelivered job cannot bill the same work twice.
 */
export const expertInvoices = pgTable(
  'expert_invoices',
  {
    id: id(),
    /** `APT-SB-2026-0001`. Built from `year` and `seq`. */
    number: text('number').notNull(),
    year: smallint('year').notNull(),
    seq: integer('seq').notNull(),
    expertUserId: uuid('expert_user_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => projectAssignments.id, { onDelete: 'restrict' }),
    /** Which piece of work this pays for, chosen by ops (e.g. `deliverable_1`). */
    workRef: text('work_ref').notNull(),
    /** `[{ description, quantity, unit, unitAmountMinor, amountMinor }]`, made-up text only. */
    lineItems: jsonb('line_items').notNull(),
    totalMinor: integer('total_minor').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    selfBilling: boolean('self_billing').notNull().default(true),
    status: text('status', { enum: EXPERT_INVOICE_STATUSES }).notNull().default('issued'),
    issuedAt: timestamptz('issued_at').notNull().defaultNow(),
    paidAt: timestamptz('paid_at'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
  },
  (t) => [
    unique('expert_invoices_number_unique').on(t.number),
    unique('expert_invoices_year_seq_unique').on(t.year, t.seq),
    unique('expert_invoices_work_unique').on(t.assignmentId, t.workRef),
    check('expert_invoices_status_check', inList('status', EXPERT_INVOICE_STATUSES)),
    check('expert_invoices_currency_check', currencyCode('currency')),
    check('expert_invoices_total_check', sql`total_minor > 0`),
    check('expert_invoices_self_billing_check', sql`self_billing`),
    check('expert_invoices_work_ref_check', identifierName('work_ref')),
    check(
      'expert_invoices_number_check',
      sql`number = 'APT-SB-' || year::text || '-' || lpad(seq::text, 4, '0')`,
    ),
    check('expert_invoices_seq_check', sql`seq > 0`),
    check(
      'expert_invoices_lines_check',
      sql`jsonb_typeof(line_items) = 'array' AND jsonb_array_length(line_items) BETWEEN 1 AND 20`,
    ),
    check('expert_invoices_paid_check', sql`(status = 'paid') = (paid_at IS NOT NULL)`),
    index('expert_invoices_expert_idx').on(t.expertUserId, t.issuedAt.desc().nullsFirst()),
    index('expert_invoices_created_by_idx').on(t.createdBy),
  ],
);

export type ExpertInvoice = typeof expertInvoices.$inferSelect;

/**
 * The money movement for one invoice. A failed or returned payout is retried
 * on the same row with `attempt + 1`, and the provider idempotency key
 * includes the attempt, so a redelivered job reuses the same provider payment.
 */
export const payouts = pgTable(
  'payouts',
  {
    id: id(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => expertInvoices.id, { onDelete: 'restrict' }),
    expertUserId: uuid('expert_user_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    provider: text('provider', { enum: PAYOUT_PROVIDERS }).notNull().default('fake'),
    providerInvoiceRef: text('provider_invoice_ref'),
    providerPaymentRef: text('provider_payment_ref'),
    status: text('status', { enum: PAYOUT_STATUSES }).notNull().default('queued'),
    attempt: smallint('attempt').notNull().default(1),
    /** A fixed reason code, never the provider's raw message. */
    failureCode: text('failure_code'),
    amountMinor: integer('amount_minor').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    requestedAt: timestamptz('requested_at').notNull().defaultNow(),
    statusChangedAt: timestamptz('status_changed_at').notNull().defaultNow(),
    paidAt: timestamptz('paid_at'),
  },
  (t) => [
    unique('payouts_invoice_unique').on(t.invoiceId),
    check('payouts_status_check', inList('status', PAYOUT_STATUSES)),
    check('payouts_provider_check', inList('provider', PAYOUT_PROVIDERS)),
    check('payouts_currency_check', currencyCode('currency')),
    check('payouts_amount_check', sql`amount_minor > 0`),
    check('payouts_attempt_check', sql`attempt BETWEEN 1 AND 20`),
    check('payouts_paid_check', sql`(status = 'paid') = (paid_at IS NOT NULL)`),
    check(
      'payouts_failure_check',
      sql`(status IN ('returned', 'failed')) = (failure_code IS NOT NULL)`,
    ),
    check(
      'payouts_failure_code_check',
      sql`failure_code IS NULL OR ${identifierName('failure_code')}`,
    ),
    check(
      'payouts_payment_ref_check',
      sql`status IN ('queued', 'failed') OR provider_payment_ref IS NOT NULL`,
    ),
    index('payouts_expert_idx').on(t.expertUserId, t.requestedAt.desc().nullsFirst()),
    index('payouts_open_idx')
      .on(t.status, t.statusChangedAt)
      .where(sql`status IN ('queued', 'processing')`),
  ],
);

export type Payout = typeof payouts.$inferSelect;

/**
 * What the fake payout provider knows, standing in for Trolley's own
 * database: recipients, payout methods (accounts), invoices and payments.
 * An idempotency key returns the record already made for it. Holds no bank
 * numbers: an account keeps its country, currency and last two digits.
 * Empty when a real provider is configured.
 */
export const fakePayoutRecords = pgTable(
  'fake_payout_records',
  {
    ref: text('ref').primaryKey(),
    kind: text('kind', { enum: FAKE_PAYOUT_RECORD_KINDS }).notNull(),
    expertUserId: uuid('expert_user_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key'),
    value: jsonb('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('fake_payout_records_kind_check', inList('kind', FAKE_PAYOUT_RECORD_KINDS)),
    check('fake_payout_records_ref_check', sql`ref ~ '^fake-(rcp|acc|inv|pmt)-[0-9a-f-]{36}$'`),
    check('fake_payout_records_value_check', jsonObject('value')),
    check(
      'fake_payout_records_key_check',
      sql`idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 200`,
    ),
    uniqueIndex('fake_payout_records_key_unique')
      .on(t.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    index('fake_payout_records_expert_idx').on(t.expertUserId, t.kind),
  ],
);

export type FakePayoutRecord = typeof fakePayoutRecords.$inferSelect;
