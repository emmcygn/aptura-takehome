import {
  ActionRow,
  Button,
  Card,
  CardSkeleton,
  ErrorState,
  formatDate,
  formatDateTime,
  Loading,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { isGone } from './application-text';
import { useRefreshOnFocus } from './use-refresh';

type Rpc = ReturnType<typeof usePrivateApi>['rpc'];
type Offer = Awaited<ReturnType<Rpc['onboarding']['myOffers']['query']>>[number];
type Choice = 'accept' | 'decline';

const offersKey = ['pipeline', 'offers'] as const;

/**
 * Set before an answer is sent, and kept until a read shows the offer is no
 * longer open. It holds no private text. It stays in this sign-in's cache, so
 * it survives moving between pages, but not a reload.
 */
const markerKey = (accountId: string, offerId: string) =>
  ['offer-answer', accountId, offerId] as const;

/** Refusals thrown inside the transaction or before it, so this request saved no answer. */
const REFUSALS: Record<string, string> = {
  requirement_changed: 'The required tests have changed. Review the offer again.',
  stale_state: 'This offer has changed, or cannot be answered. Review it again.',
  offer_expired: 'This offer has expired.',
  project_not_active: 'This project is not open right now. You can try again later.',
  invalid_input: 'This answer could not be used. Reload the page and review the offer again.',
  rate_limited: 'Too many attempts. Wait a few minutes, then try again.',
};

const STATUS: Record<Offer['status'], string> = {
  draft: 'Not sent',
  sent: 'Waiting for your answer',
  accepted: 'You accepted this offer.',
  declined: 'You declined this offer.',
  expired:
    'This offer has expired. experts@aptura.example is a demo placeholder and is not monitored.',
  withdrawn:
    'This offer is no longer available. experts@aptura.example is a demo placeholder and is not monitored.',
};

const localTime = (value: string | null) =>
  value === null
    ? 'Not specified'
    : formatDateTime(value, {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });

/** Changes whenever anything the person has to review changes. */
const reviewedVersion = (offer: Offer) =>
  JSON.stringify([
    offer.id,
    offer.agreement?.agreementHash,
    offer.agreement?.requirementsRevision,
    offer.jobTitle,
    offer.projectName,
    offer.message,
    offer.expiresAt,
    offer.terms,
  ]);

function OfferCard({
  offer,
  refresh,
  onGone,
}: {
  offer: Offer;
  refresh: () => Promise<unknown>;
  onGone: () => void;
}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const accountId = usePrivateAccountId();
  const key = markerKey(accountId, offer.id);
  const [waiting, setWaiting] = useState(() => cache.getQueryData(key) !== undefined);
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef(false);
  const open = offer.status === 'sent';
  const version = reviewedVersion(offer);
  const agreement = offer.agreement;
  const canAccept = agreement !== null && agreement.text.trim() !== '';

  function setMarker(on: boolean) {
    if (on) {
      cache.setQueryDefaults(key, { gcTime: Infinity });
      cache.setQueryData(key, true);
    } else cache.removeQueries({ queryKey: key, exact: true });
    setWaiting(on);
  }

  // Only a final status settles an answer. "Still open" doesn't, because it may arrive late.
  useEffect(() => {
    if (open) return;
    cache.removeQueries({ queryKey: markerKey(accountId, offer.id), exact: true });
    setWaiting(false);
  }, [open, cache, accountId, offer.id]);

  async function answer(choice: Choice) {
    // Checked straight away, before React can disable the buttons.
    if (running.current || cache.getQueryData(key) !== undefined || agreement === null) return;
    if (choice === 'accept' && (!canAccept || reviewed !== version)) return;
    running.current = true;
    setProblem(null);
    setMarker(true);
    let sent = false;
    const shown = { offerId: offer.id, requirementsRevision: agreement.requirementsRevision };
    try {
      const rpc = scope.forWrite(() => {
        sent = true;
      });
      await rpc.onboarding.respondToOffer.mutate(
        choice === 'accept'
          ? { ...shown, response: 'accept', agreementHash: agreement.agreementHash }
          : { ...shown, response: 'decline' },
      );
    } catch (error) {
      const { reason, uncertain, format, path } = describeProblem(error);
      const refusal =
        !uncertain && format === 'trpc' && path === 'onboarding.respondToOffer'
          ? REFUSALS[reason ?? '']
          : undefined;
      if (!sent) {
        setMarker(false);
        setProblem('Your answer was not sent. You can try again.');
      } else if (refusal !== undefined) {
        setMarker(false);
        setReviewed(null);
        setProblem(refusal);
      }
      if (isGone(error)) {
        onGone();
        return;
      }
    } finally {
      running.current = false;
    }
    await refresh();
  }

  return (
    <Card title={<span className="wrap-anywhere">Offer: {offer.jobTitle}</span>}>
      <div className="flex min-w-0 flex-col gap-4">
        <p role="status">{STATUS[offer.status]}</p>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[minmax(9rem,auto)_1fr]">
          {(
            [
              ['Project', offer.projectName ?? 'No project'],
              ['Pay', offer.payText],
              ['Estimated hours per week', String(offer.terms.hoursPerWeek ?? 'Not specified')],
              [
                'Start date',
                offer.terms.startsOn === null
                  ? 'Not specified'
                  : formatDate(offer.terms.startsOn, { timeZone: 'UTC' }),
              ],
              [open ? 'Answer by' : 'Answer deadline', localTime(offer.expiresAt)],
              ['Message from the team', offer.message ?? 'None'],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-[0.8125rem] text-ink-muted sm:pt-px">{label}</dt>
              <dd className="whitespace-pre-line wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
        {open && (
          <section aria-label="Agreement" className="flex flex-col gap-3 border-t border-line pt-4">
            <h3 className="font-medium">What you would be agreeing to</h3>
            {canAccept ? (
              <p className="rounded-lg border border-line bg-subtle p-4 text-[0.875rem] leading-relaxed whitespace-pre-line wrap-anywhere">
                {agreement.text}
              </p>
            ) : (
              <p role="alert">
                The agreement is missing, so you cannot accept. Contact the team at
                experts@aptura.example (demo placeholder; not monitored).
              </p>
            )}
            {offer.projectName !== null && (
              <p>Your agreement to join this project lasts 30 days from when you accept.</p>
            )}
            <p>Accepting this offer does not sign the main contract. That is a separate step.</p>
          </section>
        )}
        {offer.status === 'accepted' && (
          <section aria-label="Agreement" className="flex flex-col gap-3 border-t border-line pt-4">
            <h3 className="font-medium">What you agreed to</h3>
            {offer.agreedText === null ? (
              <p role="alert">
                We could not show what you agreed to. experts@aptura.example is a demo placeholder
                and is not monitored.
              </p>
            ) : (
              <p className="rounded-lg border border-line bg-subtle p-4 text-[0.875rem] leading-relaxed whitespace-pre-line wrap-anywhere">
                {offer.agreedText}
              </p>
            )}
          </section>
        )}
        {problem !== null && (
          <p role="alert" className="font-medium text-danger">
            {problem}
          </p>
        )}
        {open && waiting && (
          <div className="flex flex-col items-start gap-2">
            <p role="status">
              Your answer has been sent, or may have been. We are waiting to confirm it, so you
              cannot answer again here. If this does not change, contact the team at
              experts@aptura.example (demo placeholder; not monitored).
            </p>
            <Button onClick={refresh}>Check again</Button>
          </div>
        )}
        {open && !waiting && agreement !== null && (
          <>
            {canAccept && (
              <label className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  className="mt-1 size-4 accent-ink"
                  checked={reviewed === version}
                  onChange={(event) => setReviewed(event.target.checked ? version : null)}
                />
                <span>I have read the full agreement and the offer details above.</span>
              </label>
            )}
            <ActionRow>
              <Button
                variant="primary"
                disabled={!canAccept || reviewed !== version}
                loadingLabel="Accepting…"
                onClick={() => answer('accept')}
              >
                Accept offer
              </Button>
              <Button loadingLabel="Declining…" onClick={() => answer('decline')}>
                Decline offer
              </Button>
            </ActionRow>
            <p className="text-[0.8125rem] text-ink-muted">
              Both answers are final. Declining closes this application.
            </p>
          </>
        )}
      </div>
    </Card>
  );
}

/**
 * The signed-in expert's offers, for the onboarding page. Shows nothing if
 * there are none. It doesn't use the shared access state yet, so if access is
 * lost, it hides and clears only its own private data.
 *
 * `onAnswered` gets how many offers the server says are answered or closed.
 * It changes only when a saved status arrives, never for an uncertain answer.
 */
export function OffersSection({ onAnswered }: { onAnswered?: (count: number) => void } = {}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const [lost, setLost] = useState(false);
  const query = useQuery({
    ...scope.query(offersKey, (rpc, signal) =>
      rpc.onboarding.myOffers.query(undefined, { signal }),
    ),
    enabled: !lost,
  });
  const gone = query.isError && isGone(query.error);
  useEffect(() => {
    if (!gone && !lost) return;
    setLost(true);
    cache.removeQueries({ queryKey: offersKey, exact: true });
  }, [gone, lost, cache]);
  useRefreshOnFocus(() => {
    if (!lost) void query.refetch();
  });
  const answered = query.data?.filter((offer) => offer.status !== 'sent').length;
  useEffect(() => {
    if (answered !== undefined && !lost && !gone) onAnswered?.(answered);
  }, [answered, lost, gone, onAnswered]);

  async function refresh() {
    await query.refetch();
    // Accepting or declining also changes the application and its next steps.
    void cache.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] !== 'offer-answer' && queryKey[0] === 'pipeline' && queryKey[1] !== 'offers',
    });
    void cache.invalidateQueries({ queryKey: ['onboarding'] });
  }

  if (lost || gone) {
    return (
      <ErrorState
        title="Your offers are unavailable"
        message="You can no longer see these offers."
        onRetry={() => setLost(false)}
      />
    );
  }
  if (query.data === undefined) {
    return query.isError ? (
      <ErrorState
        title="Could not load your offers"
        message={describeProblem(query.error).message}
        onRetry={() => query.refetch()}
      />
    ) : (
      <Loading label="Loading your offers…">
        <CardSkeleton />
      </Loading>
    );
  }
  return (
    <>
      {query.isError && (
        <p role="alert">We could not check for changes to your offers. They may be out of date.</p>
      )}
      {query.data.map((offer) => (
        <OfferCard key={offer.id} offer={offer} refresh={refresh} onGone={() => setLost(true)} />
      ))}
    </>
  );
}
