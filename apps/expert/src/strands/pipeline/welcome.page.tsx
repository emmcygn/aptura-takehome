import { Button, ButtonLink, CardSkeleton, ErrorState, Loading } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { takeInvite } from '../../invite';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { HOME } from '../../site';
import { AccessGate, privateQuery } from './access';
import { problemText } from './application-text';
import { finishLater, welcomeStatusKey, type WelcomeStep } from './welcome-state';
import { CvStep, DetailsStep, type Status } from './welcome-steps';

/**
 * Where every new expert lands: a two-step setup, a CV then the details the rest of the journey
 * needs. The server says what is done (`onboarding.status`), so this page resumes at the first
 * missing step. The expert can leave at any point. Home then shows a banner to come back.
 *
 * It also links an account made from an outreach invite, once, as before.
 */
export default function Welcome() {
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <InviteClaim />
      <AccessGate
        title="Could not load your setup"
        message="You can no longer see your setup. Try again to load it."
      >
        <WelcomeFlow />
      </AccessGate>
    </div>
  );
}

/** Links the account to an outreach invite once. Experts never see sourcing data. */
function InviteClaim() {
  const { rpc } = usePrivateApi();
  const started = useRef(false);
  const [state, setState] = useState<'none' | 'working' | 'done'>('none');
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = takeInvite();
    if (token !== null) setState('working');
    rpc.outreach.claimInvite
      .mutate({ token })
      .catch(() => undefined)
      .finally(() => setState((now) => (now === 'working' ? 'done' : now)));
  }, [rpc]);
  if (state === 'none') return null;
  return (
    <p role="status" className="text-sm text-ink-muted">
      {state === 'working' ? 'Setting up your account…' : 'Your account is set up.'}
    </p>
  );
}

type Shown = WelcomeStep | 'done';

const STEP_NAMES: Record<WelcomeStep, string> = { cv: 'Your CV', details: 'Your details' };

function WelcomeFlow() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const accountId = usePrivateAccountId();
  const navigate = useNavigate();
  const key = welcomeStatusKey(accountId);
  const statusQuery = privateQuery(scope, cache, key, (rpc, signal) =>
    rpc.onboarding.status.query(undefined, { signal }),
  );
  const status = useQuery({ ...statusQuery, staleTime: 0 });
  const [shown, setShown] = useState<Shown | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  // Start where the server says, once. After that the expert moves between steps.
  useEffect(() => {
    if (shown !== null || status.data === undefined) return;
    setShown(status.data.nextStep ?? 'done');
  }, [shown, status.data]);

  // Focus follows the step, so keyboard and screen reader users land on the new heading.
  useEffect(() => {
    if (shown === null) return;
    if (!moved.current) return;
    heading.current?.focus();
  }, [shown]);

  const go = (next: Shown, text: string | null = null) => {
    moved.current = true;
    setNotice(text);
    setShown(next);
  };

  /** Reads the server's answer again and goes where it says. */
  async function settle(from: WelcomeStep) {
    let fresh: Status;
    try {
      fresh = await cache.fetchQuery({ ...statusQuery, staleTime: 0 });
    } catch (error) {
      setNotice(problemText(error));
      return;
    }
    if (fresh.complete || (from === 'details' && fresh.details)) go('done');
    else if (from === 'cv' && fresh.cv) go('details');
    else go(fresh.nextStep ?? 'done');
  }

  async function later() {
    // Home can render from the pre-mutation status cache before invalidation refetches it.
    // Mark this tab immediately as well as persisting the choice on the server.
    finishLater(accountId);
    try {
      await scope.forWrite(() => {}).experts.dismissWelcome.mutate();
      await cache.invalidateQueries({ queryKey: key });
    } catch {
      // The tab-local choice still guarantees an exit when persistence is unavailable.
    }
    void navigate({ to: HOME });
  }

  if (status.isPending || (status.data !== undefined && shown === null)) {
    return (
      <Loading label="Loading your setup…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (status.data === undefined || shown === null) {
    return (
      <ErrorState
        title="Could not load your setup"
        message={problemText(status.error)}
        onRetry={() => status.refetch()}
      />
    );
  }
  const data = status.data;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-1">
        <p className="font-heading text-xl">Your judgment is what makes AI better.</p>
        <p className="text-ink-muted">
          Two quick steps and you’re in: your CV, then a few details. About two minutes. You can
          stop at any point and pick up where you left off.
        </p>
      </div>
      <Progress shown={shown} done={data.done} />
      {notice !== null && (
        <p role="status" className="font-medium">
          {notice}
        </p>
      )}
      {shown === 'cv' && (
        <CvStep
          heading={heading}
          hasCv={data.cv}
          onNext={() => void settle('cv')}
          onSkip={() =>
            go(
              'details',
              'No CV for now. You’ll need one before you can apply, and you can add it from Home.',
            )
          }
        />
      )}
      {shown === 'details' && (
        <DetailsStep
          heading={heading}
          hasCv={data.cv}
          onBack={() => go('cv')}
          onSaved={() => settle('details')}
        />
      )}
      {shown === 'done' && <Done heading={heading} />}
      {shown !== 'done' && (
        <div className="flex flex-col gap-1 border-t border-line pt-4">
          <div>
            <Button variant="ghost" onClick={() => void later()}>
              I’ll finish later
            </Button>
          </div>
          <p className="text-sm text-ink-muted">
            We’ll keep what you’ve saved. Home has a link to come back.
          </p>
        </div>
      )}
    </div>
  );
}

/** "Step 1 of 2" and a bar that fills as the server counts each step done. */
function Progress({ shown, done }: { shown: Shown; done: number }) {
  const id = useId();
  const position = shown === 'cv' ? 1 : 2;
  const text =
    shown === 'done'
      ? 'Setup complete'
      : `Step ${position} of 2: ${STEP_NAMES[shown]} (${done} of 2 done)`;
  return (
    <div className="flex flex-col gap-2">
      <p id={id} className="text-sm font-medium">
        {text}
      </p>
      <div
        role="progressbar"
        aria-labelledby={id}
        aria-valuemin={0}
        aria-valuemax={2}
        aria-valuenow={done}
        aria-valuetext={`${done} of 2 steps done`}
        className="h-2 w-full overflow-hidden rounded-full bg-line"
      >
        <div
          className="h-full rounded-full bg-ink transition-[width] motion-reduce:transition-none"
          style={{ width: `${(done / 2) * 100}%` }}
        />
      </div>
    </div>
  );
}

function Done({ heading }: { heading: React.RefObject<HTMLHeadingElement | null> }) {
  return (
    <section aria-labelledby="welcome-done-heading" className="flex flex-col gap-3">
      <h2
        id="welcome-done-heading"
        ref={heading}
        tabIndex={-1}
        className="font-heading text-2xl focus:outline-none"
      >
        You’re set up
      </h2>
      <p>
        Your details are saved. Home shows anything still to add before your first project,
        including your CV, identity check and bank details. Pay depends on the project, and you’ll
        see it before you start.
      </p>
      <div>
        <ButtonLink href={HOME} variant="primary">
          Go to Home
        </ButtonLink>
      </div>
    </section>
  );
}
