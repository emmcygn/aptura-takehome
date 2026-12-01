import { eraseExpertPersonalData, type Db, type EraseExpertOptions } from '@aptura/db';
import { z } from 'zod';
import { erasureCleanupQueue } from './erasure-cleanup.js';
import { validateErasureHooks, type ErasureInput, type NamedErasureHook } from './hooks.js';
import { erasureHooks, validateModuleHooks } from './module-hooks.js';
import { retryableTransaction } from './transaction.js';

const userId = z.guid().transform((id) => id.toLowerCase());
const optionsSchema = z.union([
  z.strictObject({
    actorUserId: userId.nullable(),
    keepSignedContracts: z.literal(true).optional(),
  }),
  z.strictObject({
    actorUserId: userId.nullable(),
    keepSignedContracts: z.literal(false),
    approvedSignedContractIds: z.array(userId),
  }),
]);

/** Construct the sole application erasure transaction with its configured module hooks. */
export function createErasure(hooks: readonly NamedErasureHook[]) {
  const earlyHook = validateErasureHooks(hooks);
  return async (db: Db, expertId: string, options: EraseExpertOptions): Promise<void> => {
    const expert = userId.safeParse(expertId);
    const request = optionsSchema.safeParse(options);
    if (!expert.success || !request.success) throw new Error('Invalid erasure request');

    const approved =
      'approvedSignedContractIds' in request.data
        ? Object.freeze([...new Set(request.data.approvedSignedContractIds)].sort())
        : undefined;
    const input: ErasureInput = Object.freeze({
      expertId: expert.data,
      keepSignedContracts: approved === undefined,
      approvedSignedContractIds: approved ?? Object.freeze([]),
    });
    const actorUserId = request.data.actorUserId;
    const approval =
      approved === undefined
        ? { actorUserId }
        : { actorUserId, keepSignedContracts: false as const, approvedSignedContractIds: approved };

    try {
      await retryableTransaction(db, async (tx) => {
        const cleanup = erasureCleanupQueue(tx);
        await eraseExpertPersonalData(tx, input.expertId, approval, {
          async discoverUsers(reader) {
            const update: string[] = [];
            const share: string[] = [];
            const keyShare: string[] = [];
            for (const hook of hooks) {
              const plan = await hook.discoverUsers?.(reader, input);
              update.push(...(plan?.update ?? []));
              share.push(...(plan?.share ?? []));
              keyShare.push(...(plan?.keyShare ?? []));
            }
            return { update, share, keyShare };
          },
          async beforeErase(tx, actorUserId) {
            await earlyHook?.beforeErase?.(tx, Object.freeze({ ...input, actorUserId }));
          },
          async eraseModuleData(tx) {
            const hookInput = Object.freeze({ ...input, enqueueCleanup: cleanup.enqueue });
            for (const hook of hooks) await hook.run(tx, hookInput);
          },
        });
        await cleanup.flush();
      });
    } catch {
      throw new Error('Erasure could not be completed');
    }
  };
}

/** Invoke this for both an initial erasure and an approved signed-evidence release. */
export async function eraseExpert(db: Db, expertId: string, options: EraseExpertOptions) {
  validateModuleHooks();
  await createErasure(erasureHooks)(db, expertId, options);
}
