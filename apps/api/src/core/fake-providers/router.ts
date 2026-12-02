import {
  canSignAgreement,
  FakeESign,
  FakeIdentity,
  MemoryFakeStateStore,
  type Envelope,
  type IdentitySession,
} from '@aptura/ports';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { expertProcedure, router } from '../../trpc.js';
import { AppError } from '../errors/app-error.js';
import { demoAllowed, demoFake } from '../demo.js';
import { readAllowedFakeState } from './store.js';

/*
 * What the fake provider pages in the expert app call. Each half only works
 * while its provider is `fake`, never in production, and only for the expert
 * the check or contract belongs to. Anything else looks like it does not exist.
 */

/** NFKD, case-folded, spaces collapsed: "Zoë  Smith" matches "zoe\u0308 smith". */
export function normalizeSignerName(value: string): string {
  return value.normalize('NFKD').trim().replace(/\s+/g, ' ').toLowerCase();
}

function sameSignerName(typed: string, expected: string): boolean {
  return normalizeSignerName(typed) === normalizeSignerName(expected);
}

const notFound = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'This page does not exist.' });

function fakeIdentity(ctx: Context): FakeIdentity {
  const { identity } = ctx.ports;
  // The adapter, not the setting, decides: a sandbox provider whose keys are missing or still
  // REPLACE_ME falls back to this fake, and its practice page must then keep working.
  if (!demoAllowed(ctx.env) || !(identity instanceof FakeIdentity)) {
    throw notFound();
  }
  return identity;
}

function fakeESign(ctx: Context): FakeESign {
  const { esign } = ctx.ports;
  if (!demoAllowed(ctx.env) || !(esign instanceof FakeESign)) {
    throw notFound();
  }
  return esign;
}

/**
 * The options for a fake that holds only this expert's state, exactly as the
 * locked account check read it. The fake then checks its shape and return URL
 * as usual. It never reads the state again, because access may have changed.
 */
async function readAllowed(
  ctx: Context,
  expertId: string,
  ref: string,
  kind: 'identity' | 'esign',
) {
  const value = await readAllowedFakeState(ctx.db, ref, expertId, kind);
  if (value === undefined) throw notFound();
  const store = new MemoryFakeStateStore();
  await store.create(ref, value);
  return { env: ctx.env, expertAppUrl: ctx.env.EXPERT_APP_URL, store };
}

async function readSession(ctx: Context, expertId: string, ref: string): Promise<IdentitySession> {
  const options = await readAllowed(ctx, expertId, ref, 'identity');
  const session = await demoFake(ctx.env, () => new FakeIdentity(options)).getSession(ref);
  if (session === undefined) throw notFound();
  return session;
}

async function readEnvelope(ctx: Context, expertId: string, ref: string): Promise<Envelope> {
  const options = await readAllowed(ctx, expertId, ref, 'esign');
  const envelope = await demoFake(
    ctx.env,
    () => new FakeESign({ ...options, blob: ctx.ports.blob }),
  ).getEnvelope(ref);
  if (envelope === undefined) throw notFound();
  return envelope;
}

async function answer<T>(log: Context['log'], work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof Error && error.name === 'FakeStateUnavailable') throw notFound();
    const failure = new AppError({
      cause: error,
      code: 'SERVICE_UNAVAILABLE',
      reason: 'provider_unavailable',
      message: 'The provider is temporarily unavailable.',
    });
    log.error({ err: failure }, 'fake provider answer failed');
    throw failure;
  }
}

const identityView = (session: IdentitySession) => ({
  status: session.result.status,
  returnUrl: session.returnUrl,
});

const envelopeView = (envelope: Envelope) => ({
  status: envelope.status,
  returnUrl: envelope.returnUrl,
});

const ref = z.string().min(1).max(100);
const answerId = z
  .uuidv4()
  .or(z.uuidv7())
  .transform((id) => id.toLowerCase());

const identityStatus = expertProcedure
  .input(z.strictObject({ ref }))
  .query(async ({ ctx, input }) => {
    fakeIdentity(ctx);
    return identityView(await readSession(ctx, ctx.user.id, input.ref));
  });

const identityRouter = router({
  /** For the page at `/fake/identity/:ref`. */
  get: identityStatus,
  status: identityStatus,

  /** The first answer counts; later ones return it unchanged. */
  resolve: expertProcedure
    .input(z.strictObject({ ref, answerId, outcome: z.enum(['approved', 'rejected']) }))
    .mutation(async ({ ctx, input }) => {
      const provider = fakeIdentity(ctx);
      const session = await readSession(ctx, ctx.user.id, input.ref);
      if (session.result.status !== 'pending') return identityView(session);
      // Saving it checks the account again.
      return identityView(
        await answer(
          ctx.log,
          provider.resolve(input.ref, { status: input.outcome }, input.answerId),
        ),
      );
    }),
});

const esignRouter = router({
  /**
   * For the page at `/fake/sign/:ref`. `html` is the contract: show it in an
   * sandboxed iframe with a content security policy that blocks external fetches.
   * `canSign` is only there, and false, when this contract's text fails
   * `canSignAgreement`. Without it, signing can still fail on the PDF's limits.
   */
  get: expertProcedure.input(z.strictObject({ ref })).query(async ({ ctx, input }) => {
    fakeESign(ctx);
    const envelope = await readEnvelope(ctx, ctx.user.id, input.ref);
    return {
      ...envelopeView(envelope),
      html: envelope.html,
      signerName: envelope.signer.name,
      ...(canSignAgreement(envelope) ? {} : { canSign: false as const }),
    };
  }),

  status: expertProcedure.input(z.strictObject({ ref })).query(async ({ ctx, input }) => {
    fakeESign(ctx);
    return envelopeView(await readEnvelope(ctx, ctx.user.id, input.ref));
  }),

  /** The typed signature must match `signerName`, ignoring case, spacing and Unicode form. */
  sign: expertProcedure
    .input(z.strictObject({ ref, answerId, signature: z.string().trim().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const provider = fakeESign(ctx);
      const envelope = await readEnvelope(ctx, ctx.user.id, input.ref);
      if (envelope.status !== 'sent') return envelopeView(envelope);
      if (!sameSignerName(input.signature, envelope.signer.name)) {
        throw new AppError({
          code: 'BAD_REQUEST',
          reason: 'signature_mismatch',
          message: 'Type your name exactly as it is shown.',
        });
      }
      return envelopeView(
        await answer(ctx.log, provider.resolve(input.ref, 'signed', input.answerId)),
      );
    }),

  decline: expertProcedure
    .input(z.strictObject({ ref, answerId }))
    .mutation(async ({ ctx, input }) => {
      const provider = fakeESign(ctx);
      const envelope = await readEnvelope(ctx, ctx.user.id, input.ref);
      if (envelope.status !== 'sent') return envelopeView(envelope);
      return envelopeView(
        await answer(ctx.log, provider.resolve(input.ref, 'declined', input.answerId)),
      );
    }),
});

export const fakeProvidersRouter = router({ identity: identityRouter, esign: esignRouter });
