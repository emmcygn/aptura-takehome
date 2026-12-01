import { FakeESign, FakeIdentity, type Envelope, type IdentitySession } from '@aptura/ports';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { expertProcedure, router } from '../../trpc.js';
import { AppError } from '../errors/app-error.js';
import { ownsLiveFakeState } from './store.js';

/*
 * What the fake provider pages in the expert app call. Each half only works
 * while its provider is `fake`, never in production, and only for the expert
 * the check or contract belongs to. Anything else looks like it does not exist.
 */

const notFound = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'This page does not exist.' });

function fakeIdentity(ctx: Context): FakeIdentity {
  const { identity } = ctx.ports;
  if (
    ctx.env.NODE_ENV === 'production' ||
    ctx.env.IDENTITY_PROVIDER !== 'fake' ||
    !(identity instanceof FakeIdentity)
  ) {
    throw notFound();
  }
  return identity;
}

function fakeESign(ctx: Context): FakeESign {
  const { esign } = ctx.ports;
  if (
    ctx.env.NODE_ENV === 'production' ||
    ctx.env.ESIGN_PROVIDER !== 'fake' ||
    !(esign instanceof FakeESign)
  ) {
    throw notFound();
  }
  return esign;
}

async function requireOwner(
  ctx: Context,
  ref: string,
  expertId: string,
  kind: 'identity' | 'esign',
): Promise<void> {
  if (!(await ownsLiveFakeState(ctx.db, ref, expertId, kind))) throw notFound();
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
    const provider = fakeIdentity(ctx);
    await requireOwner(ctx, input.ref, ctx.user.id, 'identity');
    const session = await provider.getSession(input.ref);
    if (session === undefined) throw notFound();
    return identityView(session);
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
      await requireOwner(ctx, input.ref, ctx.user.id, 'identity');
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
   */
  get: expertProcedure.input(z.strictObject({ ref })).query(async ({ ctx, input }) => {
    const provider = fakeESign(ctx);
    await requireOwner(ctx, input.ref, ctx.user.id, 'esign');
    const envelope = await provider.getEnvelope(input.ref);
    if (envelope === undefined) throw notFound();
    return {
      ...envelopeView(envelope),
      html: envelope.html,
      signerName: envelope.signer.name,
    };
  }),

  status: expertProcedure.input(z.strictObject({ ref })).query(async ({ ctx, input }) => {
    const provider = fakeESign(ctx);
    await requireOwner(ctx, input.ref, ctx.user.id, 'esign');
    const envelope = await provider.getEnvelope(input.ref);
    if (envelope === undefined) throw notFound();
    return envelopeView(envelope);
  }),

  /** The typed signature must match `signerName`, ignoring case and outer spaces. */
  sign: expertProcedure
    .input(z.strictObject({ ref, answerId, signature: z.string().trim().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const provider = fakeESign(ctx);
      await requireOwner(ctx, input.ref, ctx.user.id, 'esign');
      const envelope = await provider.getEnvelope(input.ref);
      if (envelope === undefined) throw notFound();
      if (envelope.status !== 'sent') return envelopeView(envelope);
      if (input.signature.toLowerCase() !== envelope.signer.name.trim().toLowerCase()) {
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
      await requireOwner(ctx, input.ref, ctx.user.id, 'esign');
      return envelopeView(
        await answer(ctx.log, provider.resolve(input.ref, 'declined', input.answerId)),
      );
    }),
});

export const fakeProvidersRouter = router({ identity: identityRouter, esign: esignRouter });
