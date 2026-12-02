import { fakePayoutRecords, payoutProfiles } from '@aptura/db';
import { eq } from 'drizzle-orm';
import type { ModuleHooks } from '../../core/hooks.js';
import { seedPayouts } from './demo.js';

/*
 * Erasure: payout_profiles holds the provider recipient ref, country,
 * currency and two account digits; fake_payout_records is the fake
 * provider's copy. Both are cleared. Self-billing invoices and payouts are
 * financial records we must keep (HMRC: 6 years), so they stay; they hold
 * amounts and IDs, never bank data. A real provider also needs a
 * "delete recipient" call, queued after commit.
 */
export const hooks: ModuleHooks = {
  erasure: [
    {
      name: 'payouts.erase_payout_details',
      async run(tx, { expertId }) {
        await tx.delete(fakePayoutRecords).where(eq(fakePayoutRecords.expertUserId, expertId));
        await tx.delete(payoutProfiles).where(eq(payoutProfiles.expertUserId, expertId));
      },
    },
  ],
  demo: [
    {
      name: 'payouts.demo_payouts',
      bind: () => ({ afterCoreSeed: ({ db }) => seedPayouts(db) }),
    },
  ],
};
