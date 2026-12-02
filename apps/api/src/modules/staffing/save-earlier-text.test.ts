import { agreementAddenda, offers } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { useTestDatabase } from '../../testing/database.js';
import { projectAgreements } from './consent.js';

const database = useTestDatabase();
const terms = {
  rateMinor: 4550,
  currency: 'GBP',
  rateUnit: 'task' as const,
  hoursPerWeek: null,
  startsOn: null,
};

/** An offer the expert accepted before agreement text existed. It has no text yet. */
async function acceptedOffer() {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const owner = await makeUser(db, 'expert');
  const other = await makeUser(db, 'expert');
  const project = await makeProject(db, ops.id);
  const job = await makeJob(db, ops.id, project.id);
  const application = await makeApplication(db, owner.id, job.id);
  const [offer] = await db
    .insert(offers)
    .values({
      applicationId: application.id,
      projectId: project.id,
      status: 'accepted',
      rateMinor: terms.rateMinor,
      currency: terms.currency,
      rateUnit: terms.rateUnit,
      sentAt: new Date(),
      respondedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      createdBy: ops.id,
    })
    .returning();
  if (offer === undefined) throw new Error('The offer was not saved');
  return { owner, other, offerId: offer.id };
}

const saveEarlierText = (expertId: string, offerId: string) =>
  database.db.transaction((tx) =>
    projectAgreements.saveEarlierText(tx, { expertId, offerId, terms }),
  );

const addenda = (offerId: string) =>
  database.db.select().from(agreementAddenda).where(eq(agreementAddenda.offerId, offerId));

describe('projectAgreements.saveEarlierText', () => {
  it("saves the text once, for the offer's own expert", async () => {
    const { owner, offerId } = await acceptedOffer();
    expect(await saveEarlierText(owner.id, offerId)).toBe(true);
    expect(await saveEarlierText(owner.id, offerId)).toBe(true);
    expect(await addenda(offerId)).toMatchObject([{ expertId: owner.id, offerId }]);
  });

  it("refuses another expert's offer, and saves nothing", async () => {
    const { other, offerId } = await acceptedOffer();
    await expect(saveEarlierText(other.id, offerId)).rejects.toThrow(
      "The offer is not this expert's",
    );
    expect(await addenda(offerId)).toEqual([]);
  });

  it("does not count another expert's saved text as this offer's text", async () => {
    const { owner, other, offerId } = await acceptedOffer();
    expect(await saveEarlierText(owner.id, offerId)).toBe(true);
    await expect(saveEarlierText(other.id, offerId)).rejects.toThrow(
      "The offer is not this expert's",
    );
    expect(await addenda(offerId)).toMatchObject([{ expertId: owner.id }]);
  });
});
