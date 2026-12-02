import { Card } from '@aptura/ui';
import { AccessGate } from './access';
import { ContactPreferencesCard } from './relationship-cards';

/** A Profile tab. How and how often we get in touch. */
export default function Page() {
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <AccessGate
        title="Could not load your contact preferences"
        message="You can no longer see your contact preferences. Try again to load them."
      >
        <Card title="Contact preferences" headingLevel={2}>
          <ContactPreferencesCard />
        </Card>
      </AccessGate>
    </div>
  );
}
