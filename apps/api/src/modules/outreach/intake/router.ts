import { randomUUID } from 'node:crypto';
import { INTAKE_SOURCES } from '@aptura/db';
import { z } from 'zod';
import { pageFields } from '../../../core/paging.js';
import { checkRequestDeadline } from '../../../core/http/deadline.js';
import { opsProcedure, router } from '../../../trpc.js';
import { MAX_BATCH_RECORDS, MAX_BODY_BYTES } from './envelope.js';
import { replay } from './gate.js';
import { createPartnerKey, listPartnerKeys, revokePartnerKey } from './partner-keys.js';
import { listIntakeSources, listQuarantine, listRecentIntake } from './queries.js';
import { adapterFor } from './sources.js';
import { consumeSourceLimit, csvRecords, submitBatch } from './transport.js';

const source = z.enum(INTAKE_SOURCES);
const bodyText = z.string().min(1).max(MAX_BODY_BYTES);

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const badJson = {
  ok: false as const,
  reasons: [{ code: 'payload_invalid' as const, path: '(root)' }],
};

/** The ops side of the intake gateway: the Sources page. */
export const intakeRouter = router({
  sources: opsProcedure.query(({ ctx }) => listIntakeSources(ctx.db)),

  quarantine: opsProcedure
    .input(
      z.strictObject({
        source: source.optional(),
        cursor: pageFields(25).cursor,
        limit: pageFields(25).limit,
      }),
    )
    .query(({ ctx, input }) => listQuarantine(ctx.db, input)),

  recent: opsProcedure
    .input(
      z.strictObject({
        source: source.optional(),
        cursor: pageFields(25).cursor,
        limit: pageFields(25).limit,
      }),
    )
    .query(({ ctx, input }) => listRecentIntake(ctx.db, input)),

  /**
   * Test-send: ops pastes a payload (JSON for JSON sources, CSV text for CSV
   * ones). Ops' session is the credential, so there is no signature; it goes
   * through the source's rate limit and the same gate as a partner's request.
   */
  testSend: opsProcedure
    .input(
      z.strictObject({
        source,
        text: bodyText,
        sourceRecordId: z
          .string()
          .regex(/^[\x21-\x7e]{1,200}$/)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      checkRequestDeadline(ctx.deadline);
      const adapter = adapterFor(input.source);
      if (adapter.format === 'csv') {
        await consumeSourceLimit(ctx, input.source);
        const rows = csvRecords(input.source, input.text);
        if (!rows.ok) return rows;
        return submitBatch(ctx, {
          source: input.source,
          schemaVersion: 1,
          records: rows.rows,
          actor: ctx.user,
        });
      }
      const parsed = parseJsonText(input.text);
      if (!parsed.ok) return badJson;
      const payloads = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
      if (payloads.length > MAX_BATCH_RECORDS) {
        return { ok: false as const, reasons: [{ code: 'too_many' as const, path: 'records' }] };
      }
      const records = payloads.map((payload, index) => ({
        sourceRecordId:
          input.sourceRecordId !== undefined
            ? payloads.length === 1
              ? input.sourceRecordId
              : `${input.sourceRecordId}:${index}`
            : `ops-test:${randomUUID()}`,
        payload,
      }));
      await consumeSourceLimit(ctx, input.source);
      return submitBatch(ctx, { source: input.source, schemaVersion: 1, records, actor: ctx.user });
    }),

  /** Every partner key, newest first per source. Never a secret. */
  keys: opsProcedure.query(({ ctx }) => listPartnerKeys(ctx.db)),

  /** Makes a key. The secret is in this response only: it is not stored in the clear. */
  createKey: opsProcedure
    .input(
      z.strictObject({
        source,
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .regex(/^[^\p{Cc}]+$/u),
        expiresAt: z.iso.datetime({ offset: true }).nullable().default(null),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      checkRequestDeadline(ctx.deadline);
      return createPartnerKey(ctx, {
        source: input.source,
        name: input.name,
        expiresAt: input.expiresAt === null ? null : new Date(input.expiresAt),
        actorUserId: ctx.user.id,
      });
    }),

  /** Revokes a key. Its next request gets a 401. */
  revokeKey: opsProcedure
    .input(z.strictObject({ id: z.uuid() }))
    .mutation(({ ctx, input }) =>
      revokePartnerKey(ctx.db, { id: input.id, actorUserId: ctx.user.id }),
    ),

  /** Re-checks a quarantined record, with a fixed payload (JSON text) or as held. */
  replay: opsProcedure
    .input(
      z.strictObject({
        intakeRecordId: z.uuid(),
        payload: z.string().min(1).max(MAX_BODY_BYTES).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let payload: unknown;
      if (input.payload !== undefined) {
        const parsed = parseJsonText(input.payload);
        if (!parsed.ok) return { status: 'quarantined' as const, reasons: badJson.reasons };
        payload = parsed.value;
      }
      return replay(ctx.db, {
        intakeRecordId: input.intakeRecordId,
        payload,
        actorUserId: ctx.user.id,
      });
    }),
});
