import { Card, ErrorState } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { AccessGate, detailsKey, privateQuery, useAccess } from './access';
import { CvUpload } from './cv-upload';
import { DetailsForm } from './details-form';
import { AvailabilityCard, ContactPreferencesCard } from './relationship-cards';

function cvStatus(cv: { state: 'none' | 'ready' | 'unavailable'; uploadedAt: string | null }) {
  if (cv.state === 'ready') {
    const when =
      cv.uploadedAt === null ? '' : ` on ${new Date(cv.uploadedAt).toLocaleDateString()}`;
    return `Saved${when}`;
  }
  if (cv.state === 'unavailable') return 'Needs a new upload';
  return 'Not uploaded yet';
}

function SavedDetails() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const access = useAccess();
  const summary = useQuery(
    privateQuery(scope, cache, detailsKey, (rpc, signal) =>
      rpc.experts.myDetails.query(undefined, { signal }),
    ),
  );
  const refresh = () => {
    if (!access.isStale()) void cache.invalidateQueries({ queryKey: detailsKey });
  };
  return (
    <>
      <p>When you apply, we use the CV and details saved here. Keep them up to date.</p>
      {summary.isPending && <p role="status">Checking what you have saved…</p>}
      {summary.isError && (
        <ErrorState
          title="Could not check what you have saved"
          message={describeProblem(summary.error).message}
          onRetry={() => summary.refetch()}
        />
      )}
      {summary.isSuccess && (
        <ul className="flex flex-col gap-1">
          <li>CV: {cvStatus(summary.data.cv)}</li>
          <li>Personal details: {summary.data.complete ? 'Complete' : 'Not complete yet'}</li>
        </ul>
      )}
      <Card title="CV" headingLevel={3}>
        <CvUpload onAttached={refresh} />
      </Card>
      <Card title="Personal details" headingLevel={3}>
        <DetailsForm onSaved={refresh} />
      </Card>
      <div id="availability" className="scroll-mt-4">
        <Card title="Availability" headingLevel={3}>
          <AvailabilityCard />
        </Card>
      </div>
      <div id="contact-preferences" className="scroll-mt-4">
        <Card title="Contact preferences" headingLevel={3}>
          <ContactPreferencesCard />
        </Card>
      </div>
    </>
  );
}

/** The expert's CV and personal details. Applications use what is saved here. */
export default function ProfileSlot() {
  return (
    <section
      aria-labelledby="pipeline-profile-heading"
      className="flex w-full min-w-0 max-w-2xl flex-col gap-5"
    >
      <h2 id="pipeline-profile-heading" className="font-heading text-2xl">
        Your CV and details
      </h2>
      <AccessGate
        title="Could not load your details"
        message="You can no longer see these details. Try again to load them."
      >
        <SavedDetails />
      </AccessGate>
    </section>
  );
}
