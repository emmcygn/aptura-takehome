import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { AppError } from '../../core/errors/app-error.js';
import { rateLimitNetwork } from '../../core/http/client-ip.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import { expertProcedure, opsProcedure, publicProcedure, router } from '../../trpc.js';
import {
  lockExpertsForPersonalData,
  OUTREACH_ENROLLMENT_STATES,
  PROSPECT_STATUSES,
} from '@aptura/db';
import { parseProspectCsv } from './csv.js';
import { createSource, decideReview, importRecords, markAllUnchecked } from './identity.js';
import {
  claimInvite,
  eraseProspect,
  previewOutreach,
  startOutreach,
  unsubscribe,
} from './outreach.js';
import {
  expertSourcing,
  getProspect,
  listEnrollments,
  listProspects,
  listReviewPairs,
  listSources,
} from './queries.js';
import { intakeRouter } from './intake/router.js';
import { agentBatch } from './seed-data.js';
import { sequencesOn } from './sequences/engine.js';
import { BASELINE_TEMPLATES, TEMPLATE_KEYS } from './templates.js';
import type { ImportRow } from './identity.js';

const id = z.uuid();
/** Invite and unsubscribe tokens: 32 random bytes, base64url. */
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const IMPORT_LIMIT = { name: 'outreach.import', limit: 30, windowSeconds: 15 * 60 };
const SEND_LIMIT = { name: 'outreach.send', limit: 30, windowSeconds: 15 * 60 };
const UNSUBSCRIBE_LIMIT = { name: 'outreach.unsubscribe', limit: 20, windowSeconds: 15 * 60 };

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This prospect is unavailable.',
  });

/** Saves a batch as a new source and queues the dedup job, in one transaction. */
async function importBatch(
  ctx: { db: Parameters<typeof retryableTransaction>[0]; user: { id: string } },
  input: { kind: 'csv_upload' | 'agent_run'; label: string; rows: ImportRow[] },
) {
  return retryableTransaction(ctx.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [ctx.user.id]);
    const sourceId = await createSource(tx, {
      kind: input.kind,
      label: input.label,
      createdBy: ctx.user.id,
    });
    const result = await importRecords(tx, {
      sourceId,
      rows: input.rows,
      actor: { id: ctx.user.id },
    });
    await enqueueInTx(tx, 'outreach.resolve_identities', { requestedAt: new Date() });
    return { sourceId, ...result };
  });
}

/** Outbound sourcing. Everything is ops-only except claiming an invite and unsubscribing. */
export const outreachRouter = router({
  /** The sourcing intake gateway (docs/intake.md). */
  intake: intakeRouter,

  sources: opsProcedure.query(({ ctx }) => listSources(ctx.db)),

  prospects: opsProcedure
    .input(
      z.strictObject({
        ...pageFields(50),
        status: z.enum(PROSPECT_STATUSES).optional(),
      }),
    )
    .query(({ ctx, input }) => listProspects(ctx.db, input)),

  prospect: opsProcedure.input(z.strictObject({ prospectId: id })).query(async ({ ctx, input }) => {
    const prospect = await getProspect(ctx.db, input.prospectId);
    if (prospect === null) throw notFound();
    return prospect;
  }),

  reviewPairs: opsProcedure.query(({ ctx }) => listReviewPairs(ctx.db)),

  decideReview: opsProcedure
    .input(z.strictObject({ pairId: id, decision: z.enum(['merge', 'dismiss']) }))
    .mutation(({ ctx, input }) => decideReview(ctx.db, { ...input, actorUserId: ctx.user.id })),

  /** Stub: inserts a canned batch, as if an agent had read a speaker list. */
  runAgent: opsProcedure.mutation(async ({ ctx }) => {
    await consumeRateLimit(ctx, IMPORT_LIMIT, [ctx.user.id]);
    checkRequestDeadline(ctx.deadline);
    const { sources } = await listSources(ctx.db);
    const run = sources.filter(({ kind }) => kind === 'agent_run').length + 1;
    return importBatch(ctx, {
      kind: 'agent_run',
      label: `Sourcing agent run ${run} (stub)`,
      rows: agentBatch(run),
    });
  }),

  importCsv: opsProcedure
    .input(
      z.strictObject({
        label: z.string().trim().min(1).max(200),
        csv: z.string().min(1).max(200_000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, IMPORT_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      const parsed = parseProspectCsv(input.csv);
      if (!parsed.ok) return { ok: false as const, errors: parsed.errors };
      const result = await importBatch(ctx, {
        kind: 'csv_upload',
        label: input.label,
        rows: parsed.rows,
      });
      return { ok: true as const, ...result };
    }),

  /** Queues a full re-check of everyone. Running it twice changes nothing. */
  runDedup: opsProcedure.mutation(async ({ ctx }) => {
    await retryableTransaction(ctx.db, async (tx) => {
      await markAllUnchecked(tx);
      await enqueueInTx(tx, 'outreach.resolve_identities', { requestedAt: new Date() });
    });
    return { queued: true };
  }),

  templates: opsProcedure.query(() =>
    BASELINE_TEMPLATES.map(({ key, version, subject }) => ({ key, version, subject })),
  ),

  preview: opsProcedure
    .input(z.strictObject({ templateKey: z.enum(TEMPLATE_KEYS), prospectId: id.optional() }))
    .query(({ ctx, input }) => previewOutreach(ctx.db, ctx.env, input)),

  send: opsProcedure
    .input(
      z.strictObject({
        prospectIds: z.array(id).min(1).max(50),
        templateKey: z.enum(TEMPLATE_KEYS),
        campaign: z.string().trim().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, SEND_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return startOutreach(ctx.db, { ...input, actorUserId: ctx.user.id });
    }),

  enrollments: opsProcedure
    .input(
      z
        .strictObject({ ...pageFields(50), state: z.enum(OUTREACH_ENROLLMENT_STATES).optional() })
        .optional(),
    )
    .query(({ ctx, input }) => listEnrollments(ctx.db, input)),

  /** For the ops expert record. */
  expertSourcing: opsProcedure
    .input(z.strictObject({ expertId: id }))
    .query(({ ctx, input }) => expertSourcing(ctx.db, input.expertId)),

  eraseProspect: opsProcedure
    .input(z.strictObject({ prospectId: id }))
    .mutation(({ ctx, input }) => eraseProspect(ctx.db, { ...input, actorUserId: ctx.user.id })),

  /**
   * Which optional outreach features are on, so the ops app can hide their links.
   * Reads one setting; touches no table.
   */
  features: opsProcedure.query(({ ctx }) => ({ sequences: sequencesOn(ctx.env) })),

  /** The expert app calls this right after sign-up. Returns only whether a link was made. */
  claimInvite: expertProcedure
    .input(z.strictObject({ token: token.nullable() }))
    .mutation(({ ctx, input }) =>
      claimInvite(
        ctx.db,
        { expertId: ctx.user.id, token: input.token },
        { sequences: sequencesOn(ctx.env) },
      ),
    ),

  /** The unsubscribe link in every outreach email. Same answer for any token. */
  unsubscribe: publicProcedure.input(z.strictObject({ token })).mutation(async ({ ctx, input }) => {
    await consumeRateLimit(ctx, UNSUBSCRIBE_LIMIT, [rateLimitNetwork(ctx.http.ip)]);
    return unsubscribe(ctx.db, input.token, { sequences: sequencesOn(ctx.env) });
  }),
});
