import { check, index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, jsonObject } from './columns.js';
import { expertProfiles } from './experts.js';

/**
 * What the fake identity and e-sign providers know, standing in for the
 * vendor's own database. Holds personal data (the signer, the contract text),
 * so erasure deletes it. Empty when real providers are configured.
 */
export const fakeProviderStates = pgTable(
  'fake_provider_states',
  {
    /** The provider reference, e.g. `fake-idv-...` or `fake-env-...`. */
    ref: text('ref').primaryKey(),
    /** Whose check or contract it is: the only person who may open its page. */
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'cascade' }),
    /** Shaped by the fake adapter that wrote it, which validates it on read. */
    value: jsonb('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('fake_provider_states_value_object_check', jsonObject('value')),
    index('fake_provider_states_expert_id_idx').on(t.expertId),
    index('fake_provider_states_created_at_idx').on(t.createdAt),
  ],
);
