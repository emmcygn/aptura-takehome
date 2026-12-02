import { randomBytes } from 'node:crypto';
import type { Env } from '@aptura/config';
import {
  contactSuppressions,
  lockExpertsForPersonalData,
  outreachBuilderTemplates,
  outreachBuilderTemplateVersions,
  outreachEnrollments,
  outreachSavedFilters,
  outreachSequenceEnrollments,
  outreachSequenceSends,
  outreachSequences,
  outreachSequenceSteps,
  projects,
  prospects,
  type Db,
  type ProspectStatus,
  type SequenceEnrollmentState,
  type Tx,
} from '@aptura/db';
import { prospectDisplayId } from '@aptura/domain';
import type { EmailMessage } from '@aptura/ports';
import { and, asc, desc, eq, ilike, inArray, isNotNull, lte, ne, or, sql } from 'drizzle-orm';
import { demoAllowed } from '../../../core/demo.js';
import {
  cappedCount,
  clampLimit,
  containsPattern,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../../core/paging.js';
import { renderTemplate, TEMPLATE_KEYS } from '../../../core/email/templates/catalog.js';
import { SAMPLE_VARS } from '../../../core/email/templates/samples.js';
import { recordModuleEvent } from '../../../core/events/record-event.js';
import type { JobContext } from '../../../core/jobs/handler.js';
import { enqueueInTx } from '../../../core/jobs/outbox.js';
import {
  contactPreferenceBlock,
  expertIdForEmail,
} from '../../../core/email/contact-preferences.js';
import { retryableTransaction } from '../../../core/transaction.js';
import { events } from '../events.js';
import { clusterIds, clusterRecords, resolveRoot } from '../identity.js';
import { clusterEmails, hashEmail, hashToken } from '../outreach.js';
import { listProspects } from '../queries.js';
import { firstName } from '../templates.js';
import {
  fillHtml,
  fillText,
  renderBlocks,
  SAMPLE_VALUES,
  validateTemplate,
  variablesIn,
  type Block,
  type MergeValues,
  type TemplateProblem,
} from './blocks.js';
import {
  nextSendableAt,
  oncePerDayAllows,
  PROJECT_OUTREACH_WINDOW_DAYS,
  stepAfter,
  stopReasonFor,
  timeZoneFor,
  type PersonState,
  type StopReason,
} from './schedule.js';

/*
 * Outreach sequences: enrollment, the due-step tick, the send job and the ops
 * reads. Everything here runs only with OUTREACH_SEQUENCES=on: the router, the
 * worker schedule and the job handlers all check the flag first.
 */

export const sequencesOn = (env: Pick<Env, 'OUTREACH_SEQUENCES'>) =>
  env.OUTREACH_SEQUENCES === 'on';

/* ---------------------------------------------------------------- templates */

export function previewBuilderTemplate(input: {
  subject: string;
  blocks: readonly Block[];
  hasProject?: boolean;
}) {
  const problems = validateTemplate(input.subject, input.blocks, {
    ...(input.hasProject === undefined ? {} : { hasProject: input.hasProject }),
  });
  const rendered = renderBlocks(input.blocks);
  return {
    problems,
    subject: fillText(input.subject, SAMPLE_VALUES),
    html: fillHtml(rendered.html, SAMPLE_VALUES),
    text: fillText(rendered.text, SAMPLE_VALUES),
  };
}

/** The seven code-defined templates, rendered with their sample values. Read-only. */
export function catalogTemplates() {
  return TEMPLATE_KEYS.map((key) => {
    const rendered = renderTemplate(key, SAMPLE_VARS[key]);
    return { key, subject: rendered.subject, html: rendered.html, text: rendered.text };
  });
}

export async function listBuilderTemplates(db: Db) {
  const rows = await db
    .select({
      id: outreachBuilderTemplates.id,
      name: outreachBuilderTemplates.name,
      versionId: outreachBuilderTemplateVersions.id,
      version: outreachBuilderTemplateVersions.version,
      subject: outreachBuilderTemplateVersions.subject,
      savedAt: outreachBuilderTemplateVersions.createdAt,
      sent: sql<number>`(SELECT count(*)::int FROM ${outreachSequenceSends} s WHERE s.template_version_id = ${outreachBuilderTemplateVersions.id} AND s.send_attempted_at IS NOT NULL)`,
    })
    .from(outreachBuilderTemplates)
    .innerJoin(
      outreachBuilderTemplateVersions,
      eq(outreachBuilderTemplateVersions.templateId, outreachBuilderTemplates.id),
    )
    .orderBy(asc(outreachBuilderTemplates.name), desc(outreachBuilderTemplateVersions.version));
  const latest = new Map<string, (typeof rows)[number] & { versions: number }>();
  for (const row of rows) {
    const seen = latest.get(row.id);
    if (seen === undefined) latest.set(row.id, { ...row, versions: 1 });
    else seen.versions += 1;
  }
  return [...latest.values()].map((row) => ({
    id: row.id,
    name: row.name,
    latestVersionId: row.versionId,
    version: row.version,
    versions: row.versions,
    subject: row.subject,
    savedAt: row.savedAt.toISOString(),
  }));
}

export async function getBuilderTemplate(db: Db, templateId: string) {
  const [template] = await db
    .select()
    .from(outreachBuilderTemplates)
    .where(eq(outreachBuilderTemplates.id, templateId));
  if (template === undefined) return null;
  const versions = await db
    .select({
      id: outreachBuilderTemplateVersions.id,
      version: outreachBuilderTemplateVersions.version,
      subject: outreachBuilderTemplateVersions.subject,
      blocks: outreachBuilderTemplateVersions.blocks,
      savedAt: outreachBuilderTemplateVersions.createdAt,
      sent: sql<number>`(SELECT count(*)::int FROM ${outreachSequenceSends} s WHERE s.template_version_id = ${outreachBuilderTemplateVersions.id} AND s.send_attempted_at IS NOT NULL)`,
    })
    .from(outreachBuilderTemplateVersions)
    .where(eq(outreachBuilderTemplateVersions.templateId, templateId))
    .orderBy(desc(outreachBuilderTemplateVersions.version));
  return {
    id: template.id,
    name: template.name,
    versions: versions.map((row) => ({
      id: row.id,
      version: row.version,
      subject: row.subject,
      blocks: row.blocks as Block[],
      savedAt: row.savedAt.toISOString(),
      sent: row.sent,
    })),
  };
}

export type SaveTemplateResult =
  | { ok: true; templateId: string; versionId: string; version: number }
  | { ok: false; problems: TemplateProblem[] };

/**
 * Saves a new version. Versions are never updated, so the copy a sent step used
 * stays exactly as it was; editing a template always makes the next version.
 */
export async function saveBuilderTemplate(
  db: Db,
  input: {
    actorUserId: string;
    templateId?: string;
    name: string;
    subject: string;
    blocks: readonly Block[];
  },
): Promise<SaveTemplateResult> {
  const problems = validateTemplate(input.subject, input.blocks);
  if (problems.length > 0) return { ok: false, problems };
  const rendered = renderBlocks(input.blocks);
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    let templateId = input.templateId;
    if (templateId === undefined) {
      const [created] = await tx
        .insert(outreachBuilderTemplates)
        .values({ name: input.name.trim(), createdBy: input.actorUserId })
        .returning({ id: outreachBuilderTemplates.id });
      if (created === undefined) throw new Error('template insert returned no row');
      templateId = created.id;
    } else {
      const [locked] = await tx
        .select({ id: outreachBuilderTemplates.id })
        .from(outreachBuilderTemplates)
        .where(eq(outreachBuilderTemplates.id, templateId))
        .for('update');
      if (locked === undefined)
        return {
          ok: false,
          problems: [{ block: null, reason: 'bad_url', detail: 'template_not_found' }],
        };
    }
    const [latest] = await tx
      .select({
        version: sql<number>`coalesce(max(${outreachBuilderTemplateVersions.version}), 0)::int`,
      })
      .from(outreachBuilderTemplateVersions)
      .where(eq(outreachBuilderTemplateVersions.templateId, templateId));
    const version = (latest?.version ?? 0) + 1;
    const [saved] = await tx
      .insert(outreachBuilderTemplateVersions)
      .values({
        templateId,
        version,
        subject: input.subject.trim(),
        blocks: input.blocks,
        html: rendered.html,
        text: rendered.text,
        createdBy: input.actorUserId,
      })
      .returning({ id: outreachBuilderTemplateVersions.id });
    if (saved === undefined) throw new Error('version insert returned no row');
    return { ok: true as const, templateId, versionId: saved.id, version };
  });
}

/** Queues one test email. The worker sends it to the redirect inbox only. */
export async function queueTemplateTest(
  db: Db,
  env: Pick<Env, 'EMAIL_REDIRECT_TO'>,
  input: { versionId: string },
): Promise<{ queued: boolean; reason?: 'no_redirect' | 'not_found' }> {
  if (env.EMAIL_REDIRECT_TO === undefined) return { queued: false, reason: 'no_redirect' };
  return retryableTransaction(db, async (tx) => {
    const [version] = await tx
      .select({ id: outreachBuilderTemplateVersions.id })
      .from(outreachBuilderTemplateVersions)
      .where(eq(outreachBuilderTemplateVersions.id, input.versionId));
    if (version === undefined) return { queued: false, reason: 'not_found' as const };
    await enqueueInTx(tx, 'outreach.send_template_test', { versionId: version.id });
    return { queued: true };
  });
}

/** The worker side of a test send: sample values, and only ever the redirect inbox. */
export async function sendTemplateTest(
  { versionId }: { versionId: string },
  ctx: Pick<JobContext, 'db' | 'env' | 'ports' | 'log'>,
): Promise<void> {
  const to = ctx.env.EMAIL_REDIRECT_TO;
  if (!sequencesOn(ctx.env) || to === undefined) return;
  const [version] = await ctx.db
    .select()
    .from(outreachBuilderTemplateVersions)
    .where(eq(outreachBuilderTemplateVersions.id, versionId));
  if (version === undefined) return;
  const result = await ctx.ports.email.send({
    to,
    subject: `[test] ${fillText(version.subject, SAMPLE_VALUES)}`,
    html: fillHtml(version.html, SAMPLE_VALUES),
    text: fillText(version.text, SAMPLE_VALUES),
  });
  ctx.log.info({ outcome: result.status }, 'template test email');
}

/* ---------------------------------------------------------------- sequences */

export type SequenceProblem =
  'template_version_not_found' | 'project_not_found' | 'project_variable_needs_project';

export async function createSequence(
  db: Db,
  input: {
    actorUserId: string;
    name: string;
    projectId?: string;
    maxSteps: number;
    quietHours?: { startHour: number; endHour: number };
    steps: readonly { templateVersionId: string; delayDays: number }[];
  },
): Promise<{ ok: true; sequenceId: string } | { ok: false; problem: SequenceProblem }> {
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    if (input.projectId !== undefined) {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, input.projectId));
      if (project === undefined)
        return { ok: false as const, problem: 'project_not_found' as const };
    }
    const versionIds = [...new Set(input.steps.map((step) => step.templateVersionId))];
    const versions = await tx
      .select()
      .from(outreachBuilderTemplateVersions)
      .where(inArray(outreachBuilderTemplateVersions.id, versionIds));
    if (versions.length !== versionIds.length) {
      return { ok: false as const, problem: 'template_version_not_found' as const };
    }
    const usesProject = versions.some((version) =>
      [version.subject, version.text].some((value) => variablesIn(value).includes('projectName')),
    );
    if (usesProject && input.projectId === undefined) {
      return { ok: false as const, problem: 'project_variable_needs_project' as const };
    }
    const [sequence] = await tx
      .insert(outreachSequences)
      .values({
        name: input.name.trim(),
        projectId: input.projectId ?? null,
        maxSteps: input.maxSteps,
        quietStartHour: input.quietHours?.startHour ?? null,
        quietEndHour: input.quietHours?.endHour ?? null,
        createdBy: input.actorUserId,
      })
      .returning({ id: outreachSequences.id });
    if (sequence === undefined) throw new Error('sequence insert returned no row');
    await tx.insert(outreachSequenceSteps).values(
      input.steps.map((step, index) => ({
        sequenceId: sequence.id,
        position: index + 1,
        templateVersionId: step.templateVersionId,
        delayDays: step.delayDays,
      })),
    );
    return { ok: true as const, sequenceId: sequence.id };
  });
}

export async function setSequenceStatus(db: Db, sequenceId: string, status: 'active' | 'paused') {
  const updated = await db
    .update(outreachSequences)
    .set({ status })
    .where(eq(outreachSequences.id, sequenceId))
    .returning({ id: outreachSequences.id });
  return { updated: updated.length === 1 };
}

async function stepsOf(tx: Tx | Db, sequenceId: string) {
  return tx
    .select({
      position: outreachSequenceSteps.position,
      delayDays: outreachSequenceSteps.delayDays,
      templateVersionId: outreachSequenceSteps.templateVersionId,
      templateName: outreachBuilderTemplates.name,
      templateVersion: outreachBuilderTemplateVersions.version,
    })
    .from(outreachSequenceSteps)
    .innerJoin(
      outreachBuilderTemplateVersions,
      eq(outreachBuilderTemplateVersions.id, outreachSequenceSteps.templateVersionId),
    )
    .innerJoin(
      outreachBuilderTemplates,
      eq(outreachBuilderTemplates.id, outreachBuilderTemplateVersions.templateId),
    )
    .where(eq(outreachSequenceSteps.sequenceId, sequenceId))
    .orderBy(asc(outreachSequenceSteps.position));
}

/** Enrolled, sent per step, opened link, signed up, and stopped by reason. */
export async function sequenceFunnel(db: Db | Tx, sequenceId: string) {
  const [counts] = await db
    .select({
      enrolled: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${outreachSequenceEnrollments.state} IN ('active', 'sending'))::int`,
      completed: sql<number>`count(*) FILTER (WHERE ${outreachSequenceEnrollments.state} = 'completed')::int`,
      signedUp: sql<number>`count(*) FILTER (WHERE ${outreachSequenceEnrollments.stopReason} = 'signed_up')::int`,
    })
    .from(outreachSequenceEnrollments)
    .where(eq(outreachSequenceEnrollments.sequenceId, sequenceId));
  const stopped = await db
    .select({
      reason: outreachSequenceEnrollments.stopReason,
      count: sql<number>`count(*)::int`,
    })
    .from(outreachSequenceEnrollments)
    .where(
      and(
        eq(outreachSequenceEnrollments.sequenceId, sequenceId),
        eq(outreachSequenceEnrollments.state, 'stopped'),
      ),
    )
    .groupBy(outreachSequenceEnrollments.stopReason)
    .orderBy(asc(outreachSequenceEnrollments.stopReason));
  const sends = await db
    .select({
      position: outreachSequenceSends.position,
      sent: sql<number>`count(*) FILTER (WHERE ${outreachSequenceSends.sendOutcome} = 'accepted')::int`,
      unknown: sql<number>`count(*) FILTER (WHERE ${outreachSequenceSends.sendOutcome} = 'unknown')::int`,
    })
    .from(outreachSequenceSends)
    .innerJoin(
      outreachSequenceEnrollments,
      eq(outreachSequenceEnrollments.id, outreachSequenceSends.enrollmentId),
    )
    .where(eq(outreachSequenceEnrollments.sequenceId, sequenceId))
    .groupBy(outreachSequenceSends.position)
    .orderBy(asc(outreachSequenceSends.position));
  const [opened] = await db
    .select({ count: sql<number>`count(DISTINCT ${outreachSequenceSends.enrollmentId})::int` })
    .from(outreachSequenceSends)
    .innerJoin(
      outreachSequenceEnrollments,
      eq(outreachSequenceEnrollments.id, outreachSequenceSends.enrollmentId),
    )
    .where(
      and(
        eq(outreachSequenceEnrollments.sequenceId, sequenceId),
        isNotNull(outreachSequenceSends.linkOpenedAt),
      ),
    );
  return {
    enrolled: counts?.enrolled ?? 0,
    active: counts?.active ?? 0,
    completed: counts?.completed ?? 0,
    sentByStep: sends.map(({ position, sent, unknown }) => ({ position, sent, unknown })),
    openedLink: opened?.count ?? 0,
    signedUp: counts?.signedUp ?? 0,
    stopped: stopped.map(({ reason, count }) => ({ reason: reason ?? 'unknown', count })),
  };
}

export async function listSequences(db: Db) {
  const rows = await db
    .select({
      id: outreachSequences.id,
      name: outreachSequences.name,
      status: outreachSequences.status,
      maxSteps: outreachSequences.maxSteps,
      projectName: projects.name,
      createdAt: outreachSequences.createdAt,
    })
    .from(outreachSequences)
    .leftJoin(projects, eq(projects.id, outreachSequences.projectId))
    .orderBy(desc(outreachSequences.createdAt), asc(outreachSequences.id));
  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      maxSteps: row.maxSteps,
      projectName: row.projectName,
      steps: (await stepsOf(db, row.id)).length,
      funnel: await sequenceFunnel(db, row.id),
    })),
  );
}

export async function getSequence(db: Db, sequenceId: string) {
  const [row] = await db
    .select({
      id: outreachSequences.id,
      name: outreachSequences.name,
      status: outreachSequences.status,
      maxSteps: outreachSequences.maxSteps,
      quietStartHour: outreachSequences.quietStartHour,
      quietEndHour: outreachSequences.quietEndHour,
      projectId: outreachSequences.projectId,
      projectName: projects.name,
    })
    .from(outreachSequences)
    .leftJoin(projects, eq(projects.id, outreachSequences.projectId))
    .where(eq(outreachSequences.id, sequenceId));
  if (row === undefined) return null;
  return {
    ...row,
    steps: await stepsOf(db, sequenceId),
    funnel: await sequenceFunnel(db, sequenceId),
  };
}

/** Newest enrolment first. Backed by `outreach_sequence_enrollments_sequence_enrolled_idx`. */
const SEQUENCE_ENROLLMENT_ORDER: Keyset = {
  sort: outreachSequenceEnrollments.enrolledAt,
  cast: 'timestamptz',
  id: outreachSequenceEnrollments.id,
  direction: 'desc',
};

/** Ops: one page (50) of a sequence's enrolments, with name search and a state filter. */
export async function listSequenceEnrollments(
  db: Db,
  input: {
    sequenceId: string;
    cursor?: string | undefined;
    limit?: number;
    search?: string | undefined;
    state?: SequenceEnrollmentState | undefined;
  },
) {
  const limit = clampLimit(input.limit);
  const search = input.search?.trim();
  const matching = and(
    eq(outreachSequenceEnrollments.sequenceId, input.sequenceId),
    search ? ilike(prospects.displayName, containsPattern(search)) : undefined,
    input.state ? eq(outreachSequenceEnrollments.state, input.state) : undefined,
  );
  const rows = await db
    .select({
      pageKey: keysetKey(SEQUENCE_ENROLLMENT_ORDER),
      id: outreachSequenceEnrollments.id,
      prospectId: outreachSequenceEnrollments.prospectId,
      name: prospects.displayName,
      state: outreachSequenceEnrollments.state,
      stopReason: outreachSequenceEnrollments.stopReason,
      nextStep: outreachSequenceEnrollments.nextStep,
      nextDueAt: outreachSequenceEnrollments.nextDueAt,
      timeZone: outreachSequenceEnrollments.timeZone,
      sent: sql<number>`(SELECT count(*)::int FROM ${outreachSequenceSends} s WHERE s.enrollment_id = ${outreachSequenceEnrollments.id} AND s.send_outcome = 'accepted')`,
      openedLink: sql<boolean>`EXISTS (SELECT 1 FROM ${outreachSequenceSends} s WHERE s.enrollment_id = ${outreachSequenceEnrollments.id} AND s.link_opened_at IS NOT NULL)`,
      unknownOutcome: sql<boolean>`EXISTS (SELECT 1 FROM ${outreachSequenceSends} s WHERE s.enrollment_id = ${outreachSequenceEnrollments.id} AND s.send_outcome = 'unknown')`,
    })
    .from(outreachSequenceEnrollments)
    .innerJoin(prospects, eq(prospects.id, outreachSequenceEnrollments.prospectId))
    .where(and(matching, keysetAfter(SEQUENCE_ENROLLMENT_ORDER, input.cursor)))
    .orderBy(...keysetOrder(SEQUENCE_ENROLLMENT_ORDER))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => [row.pageKey, row.id]);
  return {
    items: page.items.map(({ pageKey: _pageKey, ...enrollment }) => ({
      ...enrollment,
      displayId: prospectDisplayId(enrollment.prospectId),
      nextDueAt: enrollment.nextDueAt?.toISOString() ?? null,
    })),
    nextCursor: page.nextCursor,
    total:
      input.cursor === undefined
        ? await cappedCount(
            db,
            db
              .select({ one: sql`1` })
              .from(outreachSequenceEnrollments)
              .innerJoin(prospects, eq(prospects.id, outreachSequenceEnrollments.prospectId))
              .where(matching),
          )
        : null,
  };
}

/* ---------------------------------------------------------------- people */

const SUPPRESSION_ORDER = ['erased', 'unsubscribed', 'bounced', 'complained', 'manual'] as const;

/** Everything the stop rules need about one person, across every merged ID and address. */
async function personState(
  tx: Tx,
  rootId: string,
): Promise<{ state: PersonState; ids: string[]; root: typeof prospects.$inferSelect | null }> {
  const [root] = await tx.select().from(prospects).where(eq(prospects.id, rootId));
  if (root === undefined || root.erasedAt !== null) {
    return {
      state: { erased: true, status: 'do_not_contact', hasEmail: false, suppression: null },
      ids: [],
      root: null,
    };
  }
  const ids = await clusterIds(tx, rootId);
  const emails = await clusterEmails(tx, ids);
  if (root.primaryEmail !== null) emails.push(root.primaryEmail.toLowerCase());
  const hashes = [...new Set(emails)].map(hashEmail);
  const rows = await tx
    .select({ reason: contactSuppressions.reason })
    .from(contactSuppressions)
    .where(
      or(
        inArray(contactSuppressions.prospectId, ids),
        hashes.length === 0 ? sql`false` : inArray(contactSuppressions.emailHash, hashes),
      ),
    );
  const reasons = new Set(rows.map(({ reason }) => reason));
  const expertId =
    root.primaryEmail === null ? undefined : await expertIdForEmail(tx, root.primaryEmail);
  const preferenceBlocked =
    expertId !== undefined &&
    (await contactPreferenceBlock(tx, { expertId, template: 'sequence.step' })) !== null;
  return {
    state: {
      erased: false,
      status: root.status,
      hasEmail: root.primaryEmail !== null,
      suppression: SUPPRESSION_ORDER.find((reason) => reasons.has(reason)) ?? null,
      preferenceBlocked,
    },
    ids,
    root,
  };
}

/** The person's time zone from the location an intake source gave, when it names one. */
async function timeZoneOf(tx: Tx, rootId: string): Promise<string | null> {
  for (const { record } of await clusterRecords(tx, rootId)) {
    const raw = record.raw as { intake?: { location?: { country?: string; region?: string } } };
    const zone = timeZoneFor(raw.intake?.location ?? null);
    if (zone !== null) return zone;
  }
  return null;
}

export type EnrollOutcome =
  'enrolled' | 'already_enrolled' | 'not_found' | 'sequence_not_found' | StopReason;

/** The most people one "enrol from saved filter" click adds. */
const ENROLL_FROM_FILTER_MAX = 200;

/** Enrolls people by ID, or everyone a saved filter finds (up to 200). */
export async function enroll(
  db: Db,
  input: {
    actorUserId: string;
    sequenceId: string;
    prospectIds?: readonly string[];
    filterId?: string;
  },
): Promise<{ results: { prospectId: string; outcome: EnrollOutcome }[] }> {
  let prospectIds = [...(input.prospectIds ?? [])];
  if (input.filterId !== undefined) {
    const [filter] = await db
      .select()
      .from(outreachSavedFilters)
      .where(eq(outreachSavedFilters.id, input.filterId));
    if (filter !== undefined) {
      // The first 200 matches, newest first, as before paging (a page is at most 100).
      let cursor: string | undefined;
      do {
        const found = await listProspects(db, {
          ...(filter.search === null ? {} : { search: filter.search }),
          ...(filter.status === null ? {} : { status: filter.status }),
          limit: Math.min(100, ENROLL_FROM_FILTER_MAX - prospectIds.length),
          cursor,
        });
        prospectIds.push(...found.items.map(({ id }) => id));
        cursor = found.nextCursor ?? undefined;
      } while (cursor !== undefined && prospectIds.length < ENROLL_FROM_FILTER_MAX);
    }
  }
  prospectIds = [...new Set(prospectIds)].sort();
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    const [sequence] = await tx
      .select({ id: outreachSequences.id })
      .from(outreachSequences)
      .where(eq(outreachSequences.id, input.sequenceId))
      .for('share');
    if (sequence === undefined) {
      return {
        results: prospectIds.map((prospectId) => ({
          prospectId,
          outcome: 'sequence_not_found' as const,
        })),
      };
    }
    const [first] = await stepsOf(tx, sequence.id);
    const delayDays = first?.delayDays ?? 0;
    const results: { prospectId: string; outcome: EnrollOutcome }[] = [];
    const seen = new Set<string>();
    for (const prospectId of prospectIds) {
      const rootId = await resolveRoot(tx, prospectId);
      if (rootId === undefined) {
        results.push({ prospectId, outcome: 'not_found' });
        continue;
      }
      if (seen.has(rootId)) {
        results.push({ prospectId, outcome: 'already_enrolled' });
        continue;
      }
      seen.add(rootId);
      await tx
        .select({ id: prospects.id })
        .from(prospects)
        .where(eq(prospects.id, rootId))
        .for('update');
      const { state, ids } = await personState(tx, rootId);
      const refused = stopReasonFor(state);
      if (refused !== null) {
        results.push({ prospectId, outcome: refused });
        continue;
      }
      const [already] = await tx
        .select({ id: outreachSequenceEnrollments.id })
        .from(outreachSequenceEnrollments)
        .where(
          and(
            eq(outreachSequenceEnrollments.sequenceId, sequence.id),
            inArray(outreachSequenceEnrollments.prospectId, ids),
          ),
        )
        .limit(1);
      if (already !== undefined) {
        results.push({ prospectId, outcome: 'already_enrolled' });
        continue;
      }
      const [enrollment] = await tx
        .insert(outreachSequenceEnrollments)
        .values({
          sequenceId: sequence.id,
          prospectId: rootId,
          nextDueAt: sql`now() + make_interval(days => ${delayDays})`,
          timeZone: await timeZoneOf(tx, rootId),
          enrolledBy: input.actorUserId,
        })
        .returning({ id: outreachSequenceEnrollments.id });
      if (enrollment === undefined) throw new Error('enrollment insert returned no row');
      await recordModuleEvent(tx, events, {
        actor: { id: input.actorUserId, role: 'ops' },
        type: 'outreach_sequence_enrollment.created',
        subjectType: 'outreach_sequence_enrollment',
        subjectId: enrollment.id,
        payload: { prospectId: rootId, sequenceId: sequence.id },
      });
      results.push({ prospectId, outcome: 'enrolled' });
    }
    return { results };
  });
}

export async function saveFilter(
  db: Db,
  input: { actorUserId: string; name: string; search?: string; status?: ProspectStatus },
) {
  const [row] = await db
    .insert(outreachSavedFilters)
    .values({
      name: input.name.trim(),
      search: input.search?.trim() || null,
      status: input.status ?? null,
      createdBy: input.actorUserId,
    })
    .returning({ id: outreachSavedFilters.id });
  return { id: row?.id ?? null };
}

export async function listFilters(db: Db) {
  return db
    .select({
      id: outreachSavedFilters.id,
      name: outreachSavedFilters.name,
      search: outreachSavedFilters.search,
      status: outreachSavedFilters.status,
    })
    .from(outreachSavedFilters)
    .orderBy(asc(outreachSavedFilters.name));
}

/** Ends every live enrollment of these people, in the caller's transaction. */
export async function stopSequencesFor(tx: Tx, prospectIds: readonly string[], reason: StopReason) {
  if (prospectIds.length === 0) return 0;
  const stopped = await tx
    .update(outreachSequenceEnrollments)
    .set({ state: 'stopped', stopReason: reason, nextDueAt: null, endedAt: sql`now()` })
    .where(
      and(
        inArray(outreachSequenceEnrollments.prospectId, [...prospectIds]),
        inArray(outreachSequenceEnrollments.state, ['active', 'sending']),
      ),
    )
    .returning({ id: outreachSequenceEnrollments.id });
  return stopped.length;
}

/** Ops logs a reply (reply detection isn't built): stops the person in every sequence. */
export async function markReplied(db: Db, input: { actorUserId: string; enrollmentId: string }) {
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    const [enrollment] = await tx
      .select({ prospectId: outreachSequenceEnrollments.prospectId })
      .from(outreachSequenceEnrollments)
      .where(eq(outreachSequenceEnrollments.id, input.enrollmentId));
    if (enrollment === undefined) return { stopped: 0 };
    const rootId = await resolveRoot(tx, enrollment.prospectId);
    const ids = rootId === undefined ? [enrollment.prospectId] : await clusterIds(tx, rootId);
    return { stopped: await stopSequencesFor(tx, ids, 'replied') };
  });
}

/** The person behind a sequence email's invite or unsubscribe token. */
export async function sequenceProspectByToken(tx: Tx, token: string) {
  const [send] = await tx
    .select({ prospectId: outreachSequenceEnrollments.prospectId })
    .from(outreachSequenceSends)
    .innerJoin(
      outreachSequenceEnrollments,
      eq(outreachSequenceEnrollments.id, outreachSequenceSends.enrollmentId),
    )
    .where(eq(outreachSequenceSends.inviteTokenHash, hashToken(token)));
  return send?.prospectId;
}

/** The invite link was opened: counted once per email. Says nothing either way. */
export async function recordLinkOpen(db: Db, token: string): Promise<void> {
  await db
    .update(outreachSequenceSends)
    .set({ linkOpenedAt: sql`now()` })
    .where(
      and(
        eq(outreachSequenceSends.inviteTokenHash, hashToken(token)),
        sql`${outreachSequenceSends.linkOpenedAt} IS NULL`,
      ),
    );
}

/* ---------------------------------------------------------------- the tick */

/** When this person last got (or may have got) an outreach email: any sequence or first touch. */
async function lastContactAt(tx: Tx, ids: readonly string[]): Promise<Date | null> {
  const [row] = await tx.execute<{ at: string | null }>(sql`
    SELECT max(at) AS at FROM (
      SELECT ${outreachSequenceSends.queuedAt} AS at FROM ${outreachSequenceSends}
      WHERE ${inArray(outreachSequenceSends.prospectId, [...ids])}
        AND ${outreachSequenceSends.sendOutcome} IS DISTINCT FROM 'not_accepted'
      UNION ALL
      SELECT ${outreachEnrollments.sendAttemptedAt} FROM ${outreachEnrollments}
      WHERE ${inArray(outreachEnrollments.prospectId, [...ids])}
        AND ${outreachEnrollments.sendAttemptedAt} IS NOT NULL
    ) contact`);
  return row?.at == null ? null : new Date(row.at);
}

/**
 * The project-outreach rule for prospects: one sequence about a project per person in
 * 7 days. Another sequence for the same project that emailed them recently wins.
 */
async function lastProjectContactAt(
  tx: Tx,
  input: { projectId: string; sequenceId: string; ids: readonly string[] },
): Promise<Date | null> {
  const [row] = await tx
    .select({ at: sql<string | null>`max(${outreachSequenceSends.queuedAt})` })
    .from(outreachSequenceSends)
    .innerJoin(
      outreachSequenceEnrollments,
      eq(outreachSequenceEnrollments.id, outreachSequenceSends.enrollmentId),
    )
    .innerJoin(outreachSequences, eq(outreachSequences.id, outreachSequenceEnrollments.sequenceId))
    .where(
      and(
        eq(outreachSequences.projectId, input.projectId),
        ne(outreachSequences.id, input.sequenceId),
        inArray(outreachSequenceSends.prospectId, [...input.ids]),
        sql`${outreachSequenceSends.sendOutcome} IS DISTINCT FROM 'not_accepted'`,
      ),
    );
  return row?.at == null ? null : new Date(row.at);
}

export type TickOutcome = 'queued' | 'deferred' | 'stopped' | 'completed' | 'skipped';

/** One due enrollment: stop, finish, defer, or queue its next step. */
async function advanceOne(tx: Tx, enrollmentId: string): Promise<TickOutcome> {
  const [enrollment] = await tx
    .select()
    .from(outreachSequenceEnrollments)
    .where(eq(outreachSequenceEnrollments.id, enrollmentId))
    .for('update');
  if (enrollment?.state !== 'active' || enrollment.nextDueAt === null) return 'skipped';
  const [{ now } = { now: new Date() }] = await tx.execute<{ now: Date }>(sql`SELECT now() AS now`);
  const nowAt = new Date(now);
  if (enrollment.nextDueAt > nowAt) return 'skipped';
  const [sequence] = await tx
    .select()
    .from(outreachSequences)
    .where(eq(outreachSequences.id, enrollment.sequenceId));
  if (sequence === undefined || sequence.status !== 'active') return 'skipped';
  const end = async (state: 'stopped' | 'completed', reason: StopReason | null) => {
    await tx
      .update(outreachSequenceEnrollments)
      .set({ state, stopReason: reason, nextDueAt: null, endedAt: sql`now()` })
      .where(eq(outreachSequenceEnrollments.id, enrollment.id));
    return state;
  };
  const defer = async (until: Date) => {
    await tx
      .update(outreachSequenceEnrollments)
      .set({ nextDueAt: until })
      .where(eq(outreachSequenceEnrollments.id, enrollment.id));
    return 'deferred' as const;
  };

  const rootId = await resolveRoot(tx, enrollment.prospectId);
  if (rootId === undefined) return end('stopped', 'erased');
  const { state, ids } = await personState(tx, rootId);
  const reason = stopReasonFor(state);
  if (reason !== null) return end('stopped', reason);

  const steps = await stepsOf(tx, sequence.id);
  const step = stepAfter(steps, enrollment.nextStep - 1, sequence.maxSteps);
  if (step === null) return end('completed', null);

  const quiet =
    sequence.quietStartHour === null || sequence.quietEndHour === null
      ? null
      : { startHour: sequence.quietStartHour, endHour: sequence.quietEndHour };
  const sendable = nextSendableAt(nowAt, enrollment.timeZone, quiet);
  if (sendable > nowAt) return defer(sendable);
  const perDay = oncePerDayAllows(await lastContactAt(tx, ids), nowAt);
  if (perDay !== null) return defer(perDay);
  if (sequence.projectId !== null) {
    const last = await lastProjectContactAt(tx, {
      projectId: sequence.projectId,
      sequenceId: sequence.id,
      ids,
    });
    const until =
      last === null ? null : new Date(last.getTime() + PROJECT_OUTREACH_WINDOW_DAYS * 86_400_000);
    if (until !== null && until > nowAt) return defer(until);
  }

  const [send] = await tx
    .insert(outreachSequenceSends)
    .values({
      enrollmentId: enrollment.id,
      position: step.position,
      templateVersionId: step.templateVersionId,
      prospectId: rootId,
    })
    .onConflictDoNothing()
    .returning({ id: outreachSequenceSends.id });
  await tx
    .update(outreachSequenceEnrollments)
    .set({ state: 'sending', nextStep: step.position, nextDueAt: null })
    .where(eq(outreachSequenceEnrollments.id, enrollment.id));
  if (send !== undefined) {
    await enqueueInTx(
      tx,
      'outreach.send_sequence_step',
      { sendId: send.id },
      { dedupeKey: `outreach.sequence_step:${enrollment.id}:${step.position}` },
    );
  }
  return 'queued';
}

/** Finds due enrollments and moves each on in its own transaction. Bounded and repeat-safe. */
export async function runSequenceTick(db: Db, limit = 100) {
  const due = await db
    .select({ id: outreachSequenceEnrollments.id })
    .from(outreachSequenceEnrollments)
    .innerJoin(outreachSequences, eq(outreachSequences.id, outreachSequenceEnrollments.sequenceId))
    .where(
      and(
        eq(outreachSequenceEnrollments.state, 'active'),
        lte(outreachSequenceEnrollments.nextDueAt, sql`now()`),
        eq(outreachSequences.status, 'active'),
      ),
    )
    .orderBy(asc(outreachSequenceEnrollments.nextDueAt), asc(outreachSequenceEnrollments.id))
    .limit(limit);
  const totals: Record<TickOutcome, number> = {
    queued: 0,
    deferred: 0,
    stopped: 0,
    completed: 0,
    skipped: 0,
  };
  for (const { id } of due) {
    const outcome = await retryableTransaction(db, (tx) => advanceOne(tx, id));
    totals[outcome] += 1;
  }
  return { ...totals, more: due.length === limit };
}

/** Ops' "Run due steps now", and the worker schedule: queue one tick. */
export async function queueTick(tx: Tx, key?: string) {
  await enqueueInTx(
    tx,
    'outreach.sequence_tick',
    { requestedAt: new Date() },
    key === undefined ? {} : { dedupeKey: key },
  );
}

/**
 * Demo and tests only: moves a sequence's clock forward by moving its own
 * timestamps back, so the next steps fall due without waiting days.
 */
export async function advanceSequenceClock(
  db: Db,
  env: Parameters<typeof demoAllowed>[0],
  input: { sequenceId: string; days: number },
): Promise<{ advanced: boolean }> {
  if (!demoAllowed(env)) return { advanced: false };
  return retryableTransaction(db, async (tx) => {
    const shift = sql`make_interval(days => ${input.days})`;
    const enrollmentIds = tx
      .select({ id: outreachSequenceEnrollments.id })
      .from(outreachSequenceEnrollments)
      .where(eq(outreachSequenceEnrollments.sequenceId, input.sequenceId));
    await tx
      .update(outreachSequenceEnrollments)
      .set({
        nextDueAt: sql`${outreachSequenceEnrollments.nextDueAt} - ${shift}`,
        enrolledAt: sql`${outreachSequenceEnrollments.enrolledAt} - ${shift}`,
      })
      .where(eq(outreachSequenceEnrollments.sequenceId, input.sequenceId));
    await tx
      .update(outreachSequenceSends)
      .set({
        queuedAt: sql`${outreachSequenceSends.queuedAt} - ${shift}`,
        sendAttemptedAt: sql`${outreachSequenceSends.sendAttemptedAt} - ${shift}`,
        sentAt: sql`${outreachSequenceSends.sentAt} - ${shift}`,
      })
      .where(inArray(outreachSequenceSends.enrollmentId, enrollmentIds));
    await queueTick(tx);
    return { advanced: true };
  });
}

/* ---------------------------------------------------------------- the send */

type Prepared = { kind: 'done' } | { kind: 'send'; message: EmailMessage };

async function mergeValues(
  tx: Tx,
  env: Pick<Env, 'EXPERT_APP_URL'>,
  input: {
    rootId: string;
    root: typeof prospects.$inferSelect;
    projectId: string | null;
    token: string;
  },
): Promise<MergeValues> {
  const base = env.EXPERT_APP_URL.replace(/\/$/, '');
  const records = await clusterRecords(tx, input.rootId);
  const sources = [...new Set(records.map(({ sourceLabel }) => sourceLabel))];
  const [project] =
    input.projectId === null
      ? []
      : await tx
          .select({ name: projects.name })
          .from(projects)
          .where(eq(projects.id, input.projectId));
  return {
    firstName: firstName(input.root.displayName),
    fullName: input.root.displayName,
    headline: input.root.headline ?? 'your field',
    projectName: project?.name ?? '',
    // Through the API, which counts the open and sends the person on to sign-up.
    inviteLink: `${base}/api/outreach/open/${input.token}`,
    unsubscribeLink: `${base}/unsubscribe?token=${input.token}`,
    sourceLabel: sources.length === 0 ? 'a public list' : sources.join(' and '),
  };
}

/**
 * The worker side of one step. Never sends twice: `send_attempted_at` is saved
 * before the email goes out, so a redelivery after a crash does nothing. An
 * unknown outcome stops the enrollment for a person to check; it is never resent.
 */
export async function deliverSequenceStep(
  { sendId }: { sendId: string },
  ctx: Pick<JobContext, 'db' | 'env' | 'ports' | 'log'>,
): Promise<void> {
  if (!sequencesOn(ctx.env)) return;
  const prepared = await retryableTransaction(ctx.db, async (tx): Promise<Prepared> => {
    const [send] = await tx
      .select()
      .from(outreachSequenceSends)
      .where(eq(outreachSequenceSends.id, sendId))
      .for('update');
    if (send === undefined || send.sendAttemptedAt !== null) return { kind: 'done' };
    const [enrollment] = await tx
      .select()
      .from(outreachSequenceEnrollments)
      .where(eq(outreachSequenceEnrollments.id, send.enrollmentId))
      .for('update');
    if (enrollment?.state !== 'sending') return { kind: 'done' };
    const stop = async (reason: StopReason) => {
      await tx
        .update(outreachSequenceEnrollments)
        .set({ state: 'stopped', stopReason: reason, nextDueAt: null, endedAt: sql`now()` })
        .where(eq(outreachSequenceEnrollments.id, enrollment.id));
      return { kind: 'done' as const };
    };
    const rootId = await resolveRoot(tx, enrollment.prospectId);
    if (rootId === undefined) return stop('erased');
    const { state, root } = await personState(tx, rootId);
    const reason = stopReasonFor(state);
    if (reason !== null || root?.primaryEmail == null) return stop(reason ?? 'no_email');
    const [sequence] = await tx
      .select({ projectId: outreachSequences.projectId })
      .from(outreachSequences)
      .where(eq(outreachSequences.id, enrollment.sequenceId));
    const [version] = await tx
      .select()
      .from(outreachBuilderTemplateVersions)
      .where(eq(outreachBuilderTemplateVersions.id, send.templateVersionId));
    if (version === undefined) return stop('send_failed');
    const token = randomBytes(32).toString('base64url');
    await tx
      .update(outreachSequenceSends)
      .set({ inviteTokenHash: hashToken(token), sendAttemptedAt: sql`now()` })
      .where(eq(outreachSequenceSends.id, send.id));
    const values = await mergeValues(tx, ctx.env, {
      rootId,
      root,
      projectId: sequence?.projectId ?? null,
      token,
    });
    return {
      kind: 'send',
      message: {
        to: root.primaryEmail,
        subject: fillText(version.subject, values),
        html: fillHtml(version.html, values),
        text: fillText(version.text, values),
        messageId: `<${send.id}@sequence.aptura>`,
        // One per step: Resend drops a repeat within 24 hours (docs/email.md).
        idempotencyKey: `outreach-sequence:${send.id}`,
        headers: {
          'List-Unsubscribe': `<${values.unsubscribeLink}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      },
    };
  });
  if (prepared.kind === 'done') return;

  const result = await ctx.ports.email.send(prepared.message);
  if (result.status === 'not_accepted' && result.retryable) {
    // Nothing went out. Clear the marker so the redelivery mints a new token and tries again.
    await ctx.db
      .update(outreachSequenceSends)
      .set({ sendAttemptedAt: null, inviteTokenHash: null })
      .where(
        and(
          eq(outreachSequenceSends.id, sendId),
          sql`${outreachSequenceSends.sendOutcome} IS NULL`,
        ),
      );
    throw new Error(`sequence email not accepted: ${result.reason}`);
  }
  await retryableTransaction(ctx.db, async (tx) => {
    const [send] = await tx
      .select()
      .from(outreachSequenceSends)
      .where(eq(outreachSequenceSends.id, sendId))
      .for('update');
    if (send === undefined) return;
    const [enrollment] = await tx
      .select()
      .from(outreachSequenceEnrollments)
      .where(eq(outreachSequenceEnrollments.id, send.enrollmentId))
      .for('update');
    if (result.status !== 'accepted') {
      await tx
        .update(outreachSequenceSends)
        .set({ sendOutcome: result.status })
        .where(eq(outreachSequenceSends.id, sendId));
      if (enrollment?.state === 'sending') {
        await tx
          .update(outreachSequenceEnrollments)
          .set({
            state: 'stopped',
            // Unknown: the server may have taken it. Never resend without a person checking.
            stopReason: result.status === 'unknown' ? 'unknown_outcome' : 'send_failed',
            nextDueAt: null,
            endedAt: sql`now()`,
          })
          .where(eq(outreachSequenceEnrollments.id, enrollment.id));
      }
      return;
    }
    await tx
      .update(outreachSequenceSends)
      .set({ sendOutcome: 'accepted', sentAt: sql`now()` })
      .where(eq(outreachSequenceSends.id, sendId));
    await recordModuleEvent(tx, events, {
      actor: null,
      type: 'outreach_sequence_send.sent',
      subjectType: 'outreach_sequence_send',
      subjectId: sendId,
      payload: { position: send.position },
    });
    // Stopped meanwhile (a reply, a sign-up): the email went, but nothing more follows.
    if (enrollment?.state !== 'sending') return;
    const [sequence] = await tx
      .select({ maxSteps: outreachSequences.maxSteps })
      .from(outreachSequences)
      .where(eq(outreachSequences.id, enrollment.sequenceId));
    const next = stepAfter(
      await stepsOf(tx, enrollment.sequenceId),
      send.position,
      sequence?.maxSteps ?? 0,
    );
    await tx
      .update(outreachSequenceEnrollments)
      .set(
        next === null
          ? {
              state: 'completed',
              nextStep: send.position + 1,
              nextDueAt: null,
              endedAt: sql`now()`,
            }
          : {
              state: 'active',
              nextStep: next.position,
              nextDueAt: sql`now() + make_interval(days => ${next.delayDays})`,
            },
      )
      .where(eq(outreachSequenceEnrollments.id, enrollment.id));
  });
  if (result.status !== 'accepted')
    ctx.log.warn({ outcome: result.status }, 'sequence email not sent');
}
