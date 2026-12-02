import { Card } from '@aptura/ui';
import { AccessGate } from './access';
import { AvailabilityCard } from './relationship-cards';

/** A Profile tab. When you can take on work, so we only bring you projects you can do. */
export default function Page() {
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <AccessGate
        title="Could not load your availability"
        message="You can no longer see your availability. Try again to load it."
      >
        <Card title="Availability" headingLevel={2}>
          <AvailabilityCard />
        </Card>
      </AccessGate>
    </div>
  );
}
