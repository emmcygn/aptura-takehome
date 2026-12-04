import { expertProfiles, users, type Tx } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { AppError } from '../errors/app-error.js';

/**
 * Refuses unless the expert can see their own offers and agreements now. Their
 * account must be active, not blocked and not erased. Paused is allowed.
 *
 * Call it first in the read's own snapshot, before reading anything private.
 * The session was checked earlier, and it doesn't check for blocked experts.
 * It takes no locks, so a change after the snapshot starts can still get a
 * reply. Never turn the refusal into an empty list, which would look real.
 */
export async function requirePrivateReadAccess(tx: Tx, expertId: string): Promise<void> {
  const [account] = await tx
    .select({
      status: users.status,
      anonymizedAt: users.anonymizedAt,
      poolStatus: expertProfiles.poolStatus,
    })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  if (
    account?.status !== 'active' ||
    account.anonymizedAt !== null ||
    account.poolStatus === 'blocked'
  ) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'account_blocked',
      message:
        'Your account cannot see this right now. experts@aptura.example is a demo placeholder and is not monitored.',
    });
  }
}
