import { identityVerifications, type Db } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe } from 'vitest';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import {
  itFollowsTheAccountCheck,
  onboardWithEverything,
  userForUpdate,
  type FinalStep,
} from '../../testing/ready-world.js';
import { refreshIdentity, startIdentity } from './identity.js';
import { checkAccount, retryingWrite, type ProviderDeps } from './operations.js';

const database = useTestDatabase();

/** Real identity code. Only the provider's answer is made up. */
function providerDeps(db: Db): ProviderDeps {
  const { env, ports, seams } = createTestApp(db).deps;
  const { identity } = ports;
  return {
    db,
    env,
    ports: {
      ...ports,
      identity: {
        createSession: (input) => identity.createSession(input),
        cleanup: (operationId) => identity.cleanup(operationId),
        getResult: () => Promise.resolve({ status: 'approved' }),
      },
    },
    lifecycle: seams.applicationLifecycle,
    readOfferTerms: null,
    signal: new AbortController().signal,
    write: retryingWrite(db),
  };
}

/** The identity check is the last thing missing. Refreshing it saves the approval. */
const identity: FinalStep = {
  prepare: async (world) => {
    const { db, expert } = world;
    await db.delete(identityVerifications).where(eq(identityVerifications.expertId, expert.id));
    const application = await onboardWithEverything(world);
    await startIdentity(providerDeps(db), expert.id);
    return {
      application,
      finish: (on: Db): Promise<unknown> => refreshIdentity(providerDeps(on), expert.id),
    };
  },
  checksFirst: true,
  savesProgress: false,
  userLock: userForUpdate,
  earlierUserLocks: 1,
};

describe('the account check before ready', () => {
  // Moved from applications/ready.test.ts. These cases also check that
  // `checkAccount` allows exactly the accounts the other finals allow.
  itFollowsTheAccountCheck(database, { identity }, checkAccount);
});
