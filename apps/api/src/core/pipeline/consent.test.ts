import { offers, projectConsents, projectInvitations, projects } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { useTestDatabase } from '../../testing/database.js';
import { readUsableConsent } from './consent.js';

const database = useTestDatabase();
const pay = { rateMinor: 4550, currency: 'GBP', rateUnit: 'task' } as const;
const soon = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

/** One expert with two applications to the same active project. */
async function makeWorld() {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const apply = async () =>
    makeApplication(db, expert.id, (await makeJob(db, ops.id, project.id)).id);
  const chosen = await apply();
  const other = await apply();
  const target = { expertId: expert.id, projectId: project.id };
  const agree = async (source: { offerId: string } | { invitationId: string }) => {
    const [consent] = await db
      .insert(projectConsents)
      .values({
        ...target,
        ...source,
        ...pay,
        consentGeneration: 1,
        requirementsRevision: 1,
        acceptedAt: new Date(),
        expiresAt: soon(),
      })
      .returning();
    return consent?.id;
  };
  return { db, ops, chosen, other, target, agree };
}

it('only counts an offer’s consent for that offer’s application', async () => {
  const { db, ops, chosen, other, target, agree } = await makeWorld();
  const now = new Date();
  const [offer] = await db
    .insert(offers)
    .values({
      applicationId: other.id,
      projectId: target.projectId,
      status: 'accepted',
      ...pay,
      sentAt: now,
      respondedAt: now,
      expiresAt: soon(),
      createdBy: ops.id,
    })
    .returning();
  if (offer === undefined) throw new Error('missing offer');
  const id = await agree({ offerId: offer.id });

  expect(await readUsableConsent(db, { ...target, applicationId: chosen.id })).toBeNull();
  expect(await readUsableConsent(db, { ...target, applicationId: other.id })).toMatchObject({ id });
  expect(await readUsableConsent(db, target)).toMatchObject({ id });
});

it('does not count an invitation’s consent for an application', async () => {
  const { db, ops, chosen, target, agree } = await makeWorld();
  const [invitation] = await db
    .insert(projectInvitations)
    .values({ ...target, ...pay, expiresAt: soon(), createdBy: ops.id })
    .returning();
  if (invitation === undefined) throw new Error('missing invitation');
  const id = await agree({ invitationId: invitation.id });

  expect(await readUsableConsent(db, { ...target, applicationId: chosen.id })).toBeNull();
  expect(await readUsableConsent(db, target)).toMatchObject({ id });
});
