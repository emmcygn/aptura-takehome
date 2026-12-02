import { ProofSection } from './proof';

/**
 * A Profile tab, and the one place for the identity check. It opens once a job you are working
 * towards needs it, so until then there is only the note below.
 */
export default function Page() {
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <div className="peer flex min-w-0 flex-col gap-stack">
        <ProofSection kinds={['identity']} />
      </div>
      <p className="hidden text-ink-muted peer-empty:block" data-testid="id-check-empty">
        Nothing to check yet. If a project needs an identity check, it opens here.
      </p>
    </div>
  );
}
