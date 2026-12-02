import { randomUUID } from 'node:crypto';
import { INTAKE_SOURCES } from '@aptura/db';
import { z } from 'zod';
import { checkRequestDeadline } from '../../../core/http/deadline.js';
import { opsProcedure, router } from '../../../trpc.js';
import { MAX_BATCH_RECORDS, MAX_BODY_BYTES } from './envelope.js';
import { replay, type GateOutcome } from './gate.js';
import { listIntakeSources, listQuarantine, listRecentIntake } from './queries.js';
import { adapterFor } from './sources.js';
import { sign, signingKey } from './signature.js';
import { consumeSourceLimit, csvRecords, handleSignedBatch, submitBatch } from './transport.js';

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
      z.strictObject({ source: source.optional(), limit: z.int().min(1).max(200).default(50) }),
    )
    .query(({ ctx, input }) => listQuarantine(ctx.db, input)),

  recent: opsProcedure
    .input(z.strictObject({ limit: z.int().min(1).max(200).default(25) }))
    .query(({ ctx, input }) => listRecentIntake(ctx.db, input.limit)),

  /**
   * Test-send: ops pastes a payload (JSON for JSON sources, CSV text for CSV
   * ones). A webhook or agent test is signed here and sent through the same
   * signature check, rate limit and gate as a real server request.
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
      if (adapter.signedHttp) {
        const body = Buffer.from(JSON.stringify({ schemaVersion: 1, records }));
        const timestamp = Math.floor(Date.now() / 1000);
        const reply = await handleSignedBatch(ctx, {
          source: input.source,
          body,
          timestamp: String(timestamp),
          signature: `v1=${sign(signingKey(ctx.env.SESSION_SECRET, input.source), timestamp, body)}`,
        });
        if (reply.status === 202) {
          const ok = reply.body as { results: GateOutcome[]; summary: Record<string, number> };
          return { ok: true as const, results: ok.results, summary: ok.summary, signed: true };
        }
        const refused = reply.body as {
          reasons?: { code: string; path: string }[];
          error: { reason: string };
        };
        return {
          ok: false as const,
          reasons: refused.reasons ?? [{ code: refused.error.reason, path: '(request)' }],
        };
      }
      await consumeSourceLimit(ctx, input.source);
      return submitBatch(ctx, { source: input.source, schemaVersion: 1, records, actor: ctx.user });
    }),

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
