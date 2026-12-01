import { sql } from 'drizzle-orm';
import {
  char,
  check,
  date,
  foreignKey,
  index,
  inet,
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
  CONTRACT_STATUSES,
  IDENTITY_VERIFICATION_STATUSES,
  OFFER_STATUSES,
  RATE_UNITS,
} from '../enums.js';
import { applications } from './applications.js';
import {
  countryCode,
  createdAt,
  currencyCode,
  id,
  identifierName,
  inList,
  jsonObject,
  sha256Hex,
  timestamptz,
  updatedAt,
} from './columns.js';
import { expertProfiles } from './experts.js';
import { files } from './files.js';
import { users } from './identity.js';
import { projects } from './projects.js';

/** Terms proposed to an expert after they pass. One live offer per application. */
export const offers = pgTable(
  'offers',
  {
    id: id(),
    applicationId: uuid('application_id')
      .notNull()
      .references(() => applications.id, { onDelete: 'restrict' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'restrict' }),
    status: text('status', { enum: OFFER_STATUSES }).notNull().default('draft'),
    /** Minor units of `currency` per `rate_unit`. */
    rateMinor: integer('rate_minor').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    rateUnit: text('rate_unit', { enum: RATE_UNITS }).notNull().default('hour'),
    hoursPerWeek: smallint('hours_per_week'),
    startsOn: date('starts_on', { mode: 'string' }),
    message: text('message'),
    sentAt: timestamptz('sent_at'),
    expiresAt: timestamptz('expires_at'),
    respondedAt: timestamptz('responded_at'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('offers_status_check', inList('status', OFFER_STATUSES)),
    check('offers_rate_unit_check', inList('rate_unit', RATE_UNITS)),
    check('offers_rate_minor_check', sql`rate_minor >= 0`),
    check('offers_currency_check', currencyCode('currency')),
    check('offers_sent_at_check', sql`status IN ('draft', 'withdrawn') OR sent_at IS NOT NULL`),
    check(
      'offers_responded_at_check',
      sql`status NOT IN ('accepted', 'declined') OR responded_at IS NOT NULL`,
    ),
    check(
      'offers_hours_per_week_check',
      sql`hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 168`,
    ),
    uniqueIndex('offers_one_live_per_application_idx')
      .on(t.applicationId)
      .where(sql`status IN ('draft', 'sent', 'accepted')`),
    index('offers_application_id_idx').on(t.applicationId),
    index('offers_project_id_idx')
      .on(t.projectId)
      .where(sql`project_id IS NOT NULL`),
    index('offers_created_by_idx').on(t.createdBy),
  ],
);

export type Offer = typeof offers.$inferSelect;
export type NewOffer = typeof offers.$inferInsert;

/** The stable identity of a contract template, e.g. the MSA. */
export const contractTemplates = pgTable(
  'contract_templates',
  {
    id: id(),
    /** Stable slug used in code, e.g. `msa`. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('contract_templates_key_unique').on(t.key),
    check('contract_templates_key_check', identifierName('key')),
    index('contract_templates_created_by_idx').on(t.createdBy),
  ],
);

export type ContractTemplate = typeof contractTemplates.$inferSelect;
export type NewContractTemplate = typeof contractTemplates.$inferInsert;

/** The text of a template at a point in time. Immutable once published (trigger). */
export const contractTemplateVersions = pgTable(
  'contract_template_versions',
  {
    id: id(),
    templateId: uuid('template_id').notNull(),
    version: integer('version').notNull(),
    /** Template text with `{{merge_field}}` placeholders. */
    body: text('body').notNull(),
    /** Null while the version is a draft. */
    publishedAt: timestamptz('published_at'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'contract_template_versions_template_fk',
      columns: [t.templateId],
      foreignColumns: [contractTemplates.id],
    }).onDelete('cascade'),
    unique('contract_template_versions_template_version_unique').on(t.templateId, t.version),
    // Target of the composite foreign key from contracts.
    unique('contract_template_versions_id_template_unique').on(t.id, t.templateId),
    check('contract_template_versions_version_check', sql`version >= 1`),
    index('contract_template_versions_created_by_idx').on(t.createdBy),
  ],
);

export type ContractTemplateVersion = typeof contractTemplateVersions.$inferSelect;
export type NewContractTemplateVersion = typeof contractTemplateVersions.$inferInsert;

/** One agreement sent to one expert, rendered from an exact template version. */
export const contracts = pgTable(
  'contracts',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    /**
     * Repeated from the version (and kept equal to it by the composite foreign
     * key) so "one open contract per expert per template" can be a unique index.
     */
    templateId: uuid('template_id').notNull(),
    templateVersionId: uuid('template_version_id').notNull(),
    /** The application this contract is part of; must be this expert's. */
    applicationId: uuid('application_id'),
    offerId: uuid('offer_id').references(() => offers.id, { onDelete: 'restrict' }),
    status: text('status', { enum: CONTRACT_STATUSES }).notNull().default('draft'),
    /** Values merged into the template; fields depend on the template. PII. */
    mergeData: jsonb('merge_data')
      .notNull()
      .default(sql`'{}'::jsonb`),
    esignProvider: text('esign_provider'),
    esignReference: text('esign_reference'),
    sentAt: timestamptz('sent_at'),
    signedAt: timestamptz('signed_at'),
    /** Permanently recorded when the approved erasure process releases this hold. */
    holdReleasedAt: timestamptz('hold_released_at'),
    signerName: text('signer_name'),
    signerIp: inet('signer_ip'),
    /** The signed PDF; must be a file this contract's expert owns. */
    signedFileId: uuid('signed_file_id'),
    /** Hash of the signed PDF: proves the stored file is the one signed. */
    signedSha256: text('signed_sha256'),
    voidedAt: timestamptz('voided_at'),
    voidReason: text('void_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'contracts_template_version_fk',
      columns: [t.templateVersionId, t.templateId],
      foreignColumns: [contractTemplateVersions.id, contractTemplateVersions.templateId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'contracts_application_fk',
      columns: [t.applicationId, t.expertId],
      foreignColumns: [applications.id, applications.expertId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'contracts_signed_file_fk',
      columns: [t.signedFileId, t.expertId],
      foreignColumns: [files.id, files.ownerUserId],
    }).onDelete('restrict'),
    check('contracts_status_check', inList('status', CONTRACT_STATUSES)),
    check('contracts_signed_at_check', sql`status <> 'signed' OR signed_at IS NOT NULL`),
    check('contracts_esign_pair_check', sql`(esign_provider IS NULL) = (esign_reference IS NULL)`),
    check('contracts_signed_sha256_check', sha256Hex('signed_sha256')),
    check('contracts_voided_at_check', sql`status <> 'voided' OR voided_at IS NOT NULL`),
    check('contracts_merge_data_check', jsonObject('merge_data')),
    // Double-clicking "send contract" must not create two envelopes. Signed and
    // voided contracts are history and do not block the next one.
    uniqueIndex('contracts_one_open_idx')
      .on(
        t.expertId,
        t.templateId,
        sql`coalesce(application_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`status IN ('draft', 'sent')`),
    uniqueIndex('contracts_esign_reference_idx')
      .on(t.esignProvider, t.esignReference)
      .where(sql`esign_reference IS NOT NULL`),
    index('contracts_expert_status_idx').on(t.expertId, t.status),
    index('contracts_template_version_idx').on(t.templateVersionId, t.templateId),
    index('contracts_application_idx')
      .on(t.applicationId, t.expertId)
      .where(sql`application_id IS NOT NULL`),
    index('contracts_offer_id_idx')
      .on(t.offerId)
      .where(sql`offer_id IS NOT NULL`),
    index('contracts_signed_file_idx')
      .on(t.signedFileId, t.expertId)
      .where(sql`signed_file_id IS NOT NULL`),
  ],
);

export type Contract = typeof contracts.$inferSelect;
export type NewContract = typeof contracts.$inferInsert;

/** One identity check with a vendor. We keep the outcome, not the document. */
export const identityVerifications = pgTable(
  'identity_verifications',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    status: text('status', { enum: IDENTITY_VERIFICATION_STATUSES }).notNull().default('pending'),
    provider: text('provider').notNull(),
    providerReference: text('provider_reference').notNull(),
    documentType: text('document_type'),
    documentCountry: char('document_country', { length: 2 }),
    failureReason: text('failure_reason'),
    /** Minimised vendor result: check names and pass/fail, no document numbers. */
    resultSummary: jsonb('result_summary'),
    completedAt: timestamptz('completed_at'),
    expiresAt: timestamptz('expires_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('identity_verifications_provider_reference_unique').on(t.provider, t.providerReference),
    check('identity_verifications_status_check', inList('status', IDENTITY_VERIFICATION_STATUSES)),
    check('identity_verifications_document_country_check', countryCode('document_country')),
    check(
      'identity_verifications_completed_at_check',
      sql`status NOT IN ('approved', 'rejected') OR completed_at IS NOT NULL`,
    ),
    uniqueIndex('identity_verifications_one_pending_idx')
      .on(t.expertId)
      .where(sql`status = 'pending'`),
    index('identity_verifications_expert_idx').on(t.expertId, t.createdAt.desc().nullsFirst()),
  ],
);

export type IdentityVerification = typeof identityVerifications.$inferSelect;
export type NewIdentityVerification = typeof identityVerifications.$inferInsert;
