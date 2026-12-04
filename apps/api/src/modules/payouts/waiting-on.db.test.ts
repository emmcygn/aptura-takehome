import { users } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { useTestDatabase } from '../../testing/database.js';
import { myPayoutStatus } from './payouts.js';

const database = useTestDatabase();

// Swarm minor 3: staffed Keiko read "Reviews usually take a day", and experts
// with an offer on screen read "Your offer is on its way".
it('picks the while-you-wait wording from the state that matters most', async () => {
  const db = database.db;
  await seed(db, { password: 'waiting on test' });
  const waiting = async (email: string) => {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (user === undefined) throw new Error(`missing ${email}`);
    return (await myPayoutStatus(db, user.id)).waitingOn;
  };
  expect(await waiting('keiko.tanaka@example.com')).toBe('approval');
  expect(await waiting('hugo.almeida@example.com')).toBe('onboarding');
  expect(await waiting('liora.venn@example.com')).toBe('project');
});
