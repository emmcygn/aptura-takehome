import { projectConsents, type Db } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe } from 'vitest';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import {
  itFollowsTheAccountCheck,
  onboardWithEverything,
  only,
  userForUpdate,
  type FinalStep,
} from '../../testing/ready-world.js';
import { readMyConsents, reconfirmConsent, withdrawConsent } from './consent.js';

const database = useTestDatabase();

/**
 * The expert withdrew their consent, and agreeing again is the last thing
 * missing. The router turns both changes off, so no route reaches this code.
 */
const consent: FinalStep = {
  prepare: async (world) => {
    const { db, expert } = world;
    const { applicationLifecycle } = createTestApp(db).deps.seams;
    const application = await onboardWithEverything(world);
    const { id: consentId } = only(
      await db.select().from(projectConsents).where(eq(projectConsents.expertId, expert.id)),
    );
    await withdrawConsent(db, { expertId: expert.id, consentId });
    const shown = (await readMyConsents(db, expert.id)).find(({ id }) => id === consentId);
    const agreementHash = shown?.agreeAgain?.agreementHash;
    if (agreementHash === undefined) throw new Error('There is nothing to agree to again');
    return {
      application,
      finish: (on: Db): Promise<unknown> =>
        reconfirmConsent(on, applicationLifecycle, {
          expertId: expert.id,
          consentId,
          requirementsRevision: 1,
          agreementHash,
        }),
    };
  },
  checksFirst: true,
  savesProgress: false,
  userLock: userForUpdate,
};

describe('the account check before ready', () => {
  // Moved from applications/ready.test.ts. onboarding/ready-identity.test.ts
  // pins `checkAccount` to the same rule.
  itFollowsTheAccountCheck(database, { consent });
});
