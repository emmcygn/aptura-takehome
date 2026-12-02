import { applications, events, jobs, offers, projects, users } from '@aptura/db';
import { eq } from 'drizzle-orm';
import type { JobContext } from '../../core/jobs/handler.js';
import { retryableTransaction } from '../../core/transaction.js';
import { sendTemplatedEmail } from '../../core/email/send-templated-email.js';

const firstName = (fullName: string) => fullName.trim().split(/\s+/)[0] ?? fullName;

/**
 * `offer.sent` → the "offer and contract" email to the expert. Reads the saved offer, never
 * the event payload (which holds no pay). The event ID is the dedupe key, so a redelivered
 * dispatch queues nothing new.
 */
export function dispatchOfferEmail(
  { eventId }: { eventId: string },
  { db, env }: Pick<JobContext, 'db' | 'env'>,
): Promise<void> {
  return retryableTransaction(db, async (tx) => {
    const [event] = await tx
      .select({ type: events.type, subjectId: events.subjectId, expertId: events.expertId })
      .from(events)
      .where(eq(events.id, eventId));
    if (event?.type !== 'offer.sent' || event.expertId === null) return;
    const [offer] = await tx
      .select({
        status: offers.status,
        rateMinor: offers.rateMinor,
        currency: offers.currency,
        rateUnit: offers.rateUnit,
        expiresAt: offers.expiresAt,
        applicationId: offers.applicationId,
        jobTitle: jobs.title,
        projectName: projects.name,
        fullName: users.fullName,
        expertId: applications.expertId,
      })
      .from(offers)
      .innerJoin(applications, eq(applications.id, offers.applicationId))
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .innerJoin(users, eq(users.id, applications.expertId))
      .leftJoin(projects, eq(projects.id, offers.projectId))
      .where(eq(offers.id, event.subjectId));
    // Only an offer that is still open, for the expert the event names.
    if (offer?.status !== 'sent' || offer.expertId !== event.expertId) return;
    await sendTemplatedEmail(tx, {
      to: { userId: offer.expertId },
      template: 'offer.sent',
      vars: {
        firstName: firstName(offer.fullName),
        jobTitle: offer.jobTitle,
        projectName: offer.projectName ?? offer.jobTitle,
        pay: { rateMinor: offer.rateMinor, currency: offer.currency, rateUnit: offer.rateUnit },
        ...(offer.expiresAt === null
          ? {}
          : { respondBy: offer.expiresAt.toISOString().slice(0, 10) }),
        offerUrl: `${env.EXPERT_APP_URL.replace(/\/$/, '')}/applications/${offer.applicationId}`,
      },
      dedupeKey: `offer.sent:${eventId}`,
    });
  });
}
