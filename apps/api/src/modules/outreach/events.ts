import {
  contactSuppressions,
  INTAKE_SOURCES,
  INTAKE_STATUSES,
  intakeRecords,
  outreachEnrollments,
  PROSPECT_MERGE_RULES,
  prospectMerges,
  prospects,
  prospectSources,
} from '@aptura/db';
import { and, eq, isNotNull } from 'drizzle-orm';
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
    'intake_record.received': {
      subjectType: 'intake_record',
      payload: { source: f.enum(INTAKE_SOURCES), status: f.enum(INTAKE_STATUSES) },
    },
    'intake_record.replayed': {
      subjectType: 'intake_record',
      payload: { status: f.enum(INTAKE_STATUSES) },
    },
    'intake_record.imported': { subjectType: 'intake_record', payload: { prospectId: f.id() } },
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
  },
);
