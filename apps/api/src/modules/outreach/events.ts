import {
  contactSuppressions,
  INTAKE_SOURCES,
  INTAKE_STATUSES,
  intakePartnerKeys,
  intakeRecords,
  outreachEnrollments,
  outreachSequenceEnrollments,
  outreachSequenceSends,
  PROSPECT_MERGE_RULES,
  prospectMerges,
  prospects,
  prospectSources,
} from '@aptura/db';
import { and, eq, isNotNull } from 'drizzle-orm';
import { INTAKE_KEY_USE_OUTCOMES } from './intake/key-outcomes.js';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

/*
 * Prospects are not users, so these events never carry a name, an email or a
 * list row. Payloads hold IDs, enums and counts only.
 */
export const events = withEventChecks(
  defineEvents({
    'prospect_source.imported': {
      subjectType: 'prospect_source',
      payload: { recordCount: f.number(), createdCount: f.number() },
    },
    'prospect.merged': {
      subjectType: 'prospect',
      payload: { intoId: f.id(), rule: f.enum(PROSPECT_MERGE_RULES), automatic: f.boolean() },
    },
    'prospect.converted': {
      subjectType: 'prospect',
      payload: { viaInvite: f.boolean() },
    },
    'prospect.unsubscribed': { subjectType: 'prospect', payload: {} },
    'prospect.erased': { subjectType: 'prospect', payload: {} },
    'outreach_enrollment.created': {
      subjectType: 'outreach_enrollment',
      payload: { prospectId: f.id() },
    },
    'outreach_enrollment.sent': { subjectType: 'outreach_enrollment', payload: {} },
    'outreach_sequence_enrollment.created': {
      subjectType: 'outreach_sequence_enrollment',
      payload: { prospectId: f.id(), sequenceId: f.id() },
    },
    'outreach_sequence_send.sent': {
      subjectType: 'outreach_sequence_send',
      payload: { position: f.number() },
    },
    'intake_record.received': {
      subjectType: 'intake_record',
      payload: { source: f.enum(INTAKE_SOURCES), status: f.enum(INTAKE_STATUSES) },
    },
    'intake_record.replayed': {
      subjectType: 'intake_record',
      payload: { status: f.enum(INTAKE_STATUSES) },
    },
    'intake_record.imported': { subjectType: 'intake_record', payload: { prospectId: f.id() } },
    // Partner keys: the audit trail. Never the secret, never the request body.
    'intake_key.created': {
      subjectType: 'intake_key',
      payload: { source: f.enum(INTAKE_SOURCES), expires: f.boolean() },
    },
    'intake_key.revoked': {
      subjectType: 'intake_key',
      payload: { source: f.enum(INTAKE_SOURCES) },
    },
    'intake_key.used': {
      subjectType: 'intake_key',
      payload: { source: f.enum(INTAKE_SOURCES), outcome: f.enum(INTAKE_KEY_USE_OUTCOMES) },
    },
  }),
  {
    'prospect_source.imported': async (tx, event) => {
      if (event.actor !== null && event.actor.role !== 'ops') return false;
      const [source] = await tx
        .select({ id: prospectSources.id })
        .from(prospectSources)
        .where(eq(prospectSources.id, event.subjectId));
      return source !== undefined;
    },
    'prospect.merged': async (tx, event, { intoId }) => {
      if (event.actor !== null && event.actor.role !== 'ops') return false;
      const [merge] = await tx
        .select({ id: prospectMerges.id })
        .from(prospectMerges)
        .where(and(eq(prospectMerges.fromId, event.subjectId), eq(prospectMerges.toId, intoId)));
      return merge !== undefined;
    },
    'prospect.converted': async (tx, event) => {
      if (event.expertId === undefined) return false;
      const [row] = await tx
        .select({ expertUserId: prospects.expertUserId })
        .from(prospects)
        .where(eq(prospects.id, event.subjectId));
      return row?.expertUserId === event.expertId;
    },
    'prospect.unsubscribed': async (tx, event) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ id: contactSuppressions.id })
        .from(contactSuppressions)
        .where(eq(contactSuppressions.prospectId, event.subjectId));
      return row !== undefined;
    },
    'prospect.erased': async (tx, event) => {
      const [row] = await tx
        .select({ id: prospects.id })
        .from(prospects)
        .where(and(eq(prospects.id, event.subjectId), isNotNull(prospects.erasedAt)));
      return row !== undefined;
    },
    'outreach_enrollment.created': async (tx, event, { prospectId }) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({ prospectId: outreachEnrollments.prospectId })
        .from(outreachEnrollments)
        .where(eq(outreachEnrollments.id, event.subjectId));
      return row?.prospectId === prospectId;
    },
    'outreach_enrollment.sent': async (tx, event) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ sentAt: outreachEnrollments.sentAt })
        .from(outreachEnrollments)
        .where(eq(outreachEnrollments.id, event.subjectId));
      return row?.sentAt != null;
    },
    'outreach_sequence_enrollment.created': async (tx, event, { prospectId, sequenceId }) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({
          prospectId: outreachSequenceEnrollments.prospectId,
          sequenceId: outreachSequenceEnrollments.sequenceId,
        })
        .from(outreachSequenceEnrollments)
        .where(eq(outreachSequenceEnrollments.id, event.subjectId));
      return row?.prospectId === prospectId && row.sequenceId === sequenceId;
    },
    'outreach_sequence_send.sent': async (tx, event, { position }) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ sentAt: outreachSequenceSends.sentAt, position: outreachSequenceSends.position })
        .from(outreachSequenceSends)
        .where(eq(outreachSequenceSends.id, event.subjectId));
      return row?.sentAt != null && row.position === position;
    },
    'intake_record.received': async (tx, event, { source }) => {
      if (event.actor !== null && event.actor.role !== 'ops') return false;
      const [row] = await tx
        .select({ source: intakeRecords.source })
        .from(intakeRecords)
        .where(eq(intakeRecords.id, event.subjectId));
      return row?.source === source;
    },
    'intake_record.replayed': async (tx, event) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({ id: intakeRecords.id })
        .from(intakeRecords)
        .where(eq(intakeRecords.id, event.subjectId));
      return row !== undefined;
    },
    'intake_record.imported': async (tx, event, { prospectId }) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ prospectId: intakeRecords.prospectId })
        .from(intakeRecords)
        .where(eq(intakeRecords.id, event.subjectId));
      return row?.prospectId === prospectId;
    },
    'intake_key.created': async (tx, event, { source }) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({ source: intakePartnerKeys.source })
        .from(intakePartnerKeys)
        .where(eq(intakePartnerKeys.id, event.subjectId));
      return row?.source === source;
    },
    'intake_key.revoked': async (tx, event, { source }) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({ source: intakePartnerKeys.source })
        .from(intakePartnerKeys)
        .where(
          and(eq(intakePartnerKeys.id, event.subjectId), isNotNull(intakePartnerKeys.revokedAt)),
        );
      return row?.source === source;
    },
    'intake_key.used': async (tx, event, { source }) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ source: intakePartnerKeys.source })
        .from(intakePartnerKeys)
        .where(eq(intakePartnerKeys.id, event.subjectId));
      return row?.source === source;
    },
  },
);
