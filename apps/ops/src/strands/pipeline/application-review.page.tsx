import { Button, ButtonLink, Card, EmptyState, ErrorState, formatPay } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import type { ApiScope } from '../../trpc';
import { applicantFilters, isLostAccess, STATUS_LABELS, uuid } from './applicants.page';
import { ReviewForm } from './review-form';

type Review = Awaited<ReturnType<ApiScope['rpc']['applications']['opsGet']['query']>>;

const STEP_LABELS: Record<Review['steps'][number]['kind'], string> = {
  cv: 'CV',
  details: 'Details',
  assessment: 'Assessment',
  project_test: 'Project test',
  identity: 'Identity check',
  contract: 'Contract',
};

export default function Page({ params }: PageProps) {
  const search = useLocation({ select: (location) => location.searchStr });
  const applicationId = params.applicationId ?? '';
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Link
        to="/applicants"
        search={applicantFilters(search)}
        className="self-start text-ink-muted rounded-sm underline decoration-brand-grey underline-offset-4 hover:decoration-ink"
      >
        Back to experts in review
      </Link>
      {uuid.test(applicationId) ? (
        <ApplicationReview key={applicationId} applicationId={applicationId} />
      ) : (
        <EmptyState title="Application not found." />
      )}
    </div>
  );
}

const UNSURE =
  'We could not confirm whether this application was passed. Reload it to check its status.';

function ApplicationReview({ applicationId }: { applicationId: string }) {
  const { query, rpc, queryClient } = usePrivateApi();
  // Set when any request shows that access was lost. Nothing private may stay, on screen or in
  // the cache, and nothing reads again until Retry.
  const [lost, setLost] = useState<string | null>(null);
  const details = useQuery({
    ...query(['applications', 'opsGet', applicationId], (api, signal) =>
      api.applications.opsGet.query({ applicationId }, { signal }),
    ),
    enabled: lost === null,
    refetchOnWindowFocus: true,
  });
  const [message, setMessage] = useState<string | null>(null);
  const [reloadRequired, setReloadRequired] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const lostNow = useRef(false);
  const problem = details.isError ? describeProblem(details.error) : null;
  const refused = isLostAccess(problem) ? problem.message : null;

  function loseAccess(text: string) {
    lostNow.current = true;
    setLost(text);
    void queryClient.cancelQueries({ queryKey: ['applications'] });
    queryClient.removeQueries({ queryKey: ['applications'] });
  }
  useEffect(() => {
    if (refused !== null) loseAccess(refused);
  }, [refused]);

  /** Gives true only if a new read worked. A failed one keeps the decision off. */
  async function reload() {
    setBusy(true);
    try {
      const result = await details.refetch();
      if (!result.isSuccess || lostNow.current) return false;
      setReloadRequired(false);
      setMessage(null);
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function pass() {
    if (inFlight.current || reloadRequired || lostNow.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    // Whatever the reply says, only a new read can show the saved status and result. The app
    // can't yet prove that a refusal came from this request, so every error is uncertain. The
    // server refuses a repeated pass, so sending one again after a reload is safe.
    setReloadRequired(true);
    try {
      const reply = await rpc.applications.pass.mutate({ applicationId });
      const worked = reply.applicationId === applicationId;
      setMessage(
        worked
          ? 'This application was passed, but we could not load its saved status and result. Reload it.'
          : UNSURE,
      );
      if (worked) await reload();
    } catch (error) {
      const failure = describeProblem(error);
      if (isLostAccess(failure)) loseAccess(failure.message);
      else setMessage(UNSURE);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
    if (!lostNow.current)
      void queryClient.invalidateQueries({ queryKey: ['applications', 'opsList'] });
  }

  if (lost !== null || refused !== null) {
    return (
      <ErrorState
        title="This application is unavailable"
        message={lost ?? refused ?? ''}
        onRetry={() => {
          lostNow.current = false;
          setMessage(null);
          setLost(null);
        }}
      />
    );
  }
  const data = details.data;
  if (data === undefined) {
    return problem ? (
      <ErrorState message={problem.message} onRetry={() => details.refetch()} />
    ) : (
      <p role="status">Loading application…</p>
    );
  }
  // Never show old results beside a decision that may have changed them.
  const current = !reloadRequired;

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.75fr)]">
      {problem && (
        <div className="lg:col-span-2">
          <ErrorState
            message="We could not refresh this application. The information below may be out of date."
            onRetry={() => details.refetch()}
          />
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-4">
        <Card className="flex flex-col gap-2 wrap-anywhere">
          <h2 className="font-heading text-[1.75rem] leading-tight tracking-[-0.01em]">
            {data.job.title}
          </h2>
          <p>{data.expert.name ?? 'Expert details erased'}</p>
          <ButtonLink href={`/experts/${data.expert.id}`}>Open expert record</ButtonLink>
          <p className="text-ink-muted">
            Expert ID <span className="font-mono text-xs">{data.expert.id}</span>
          </p>
          {current && <p className="font-medium">Status: {STATUS_LABELS[data.status]}</p>}
          <p>Accepted listing revision {data.listingRevision ?? 'unavailable'}</p>
          {current && data.pausedQuiz && (
            <p>The account is paused. The expert cannot start this quiz.</p>
          )}
          {data.status === 'declined' && data.decision?.visibleReason && (
            <p>
              <strong>Reason shown to the expert</strong>
              <br />
              {data.decision.visibleReason}
            </p>
          )}
          {current && data.status === 'passed' && (
            <div className="flex flex-col items-start gap-2">
              <p role="status">Next step is to send an offer.</p>
              <ButtonLink variant="primary" href={`/applications/${applicationId}/offer`}>
                Send offer
              </ButtonLink>
            </div>
          )}
        </Card>
        {current ? (
          <Steps data={data} />
        ) : (
          <p role="status">Results are hidden until you reload.</p>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <Card className="wrap-anywhere">
          <CurrentDetails details={data.details} />
        </Card>
        <Card className="wrap-anywhere">
          <CvReview
            key={data.cv}
            applicationId={applicationId}
            cv={data.cv}
            onAccessLost={loseAccess}
          />
          <PageSlot name="applicants" params={{ applicationId }} />
        </Card>
        <Card>
          <ReviewForm
            refusal={data.actions.pass}
            busy={busy || details.isFetching}
            message={message}
            reloadRequired={reloadRequired}
            reload={() => void reload()}
            pass={() => void pass()}
          />
        </Card>
      </div>
    </div>
  );
}

function Steps({ data }: { data: Review }) {
  return (
    <Card className="flex flex-col gap-3 wrap-anywhere">
      <h2 className="font-heading text-[1.375rem] leading-tight">Application steps</h2>
      {data.steps.length === 0 ? (
        <p>No steps were saved for this application.</p>
      ) : (
        <ul className="divide-y divide-line">
          {data.steps.map((step) => (
            <li
              key={step.id}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2"
            >
              <span>{step.title ?? STEP_LABELS[step.kind]}</span>
              <span className="capitalize">{step.status.replaceAll('_', ' ')}</span>
              {step.score !== null && <span className="text-sm">Score {step.score} / 100</span>}
              {data.newerFailStepIds.includes(step.id) && (
                <p className="w-full">
                  The expert has since failed this assessment on another application, so this older
                  pass can’t be used.
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.notices.length > 0 && (
        <section aria-labelledby="changed-results" className="border-t border-line pt-3">
          <h3 id="changed-results" className="font-semibold">
            Changed results
          </h3>
          <ul className="space-y-3">
            {data.notices.map((notice) => (
              <li key={notice.applicationStepId}>
                {data.steps.find(({ id }) => id === notice.applicationStepId)?.title ??
                  'Assessment'}{' '}
                changed to {notice.state.replaceAll('_', ' ')}
                {notice.score === null ? '.' : ` (score ${notice.score} / 100).`}
              </li>
            ))}
          </ul>
        </section>
      )}
    </Card>
  );
}

function rateText(rate: NonNullable<Review['details']>['hourlyRate']): string {
  if (rate === null) return 'Not given';
  try {
    return formatPay({ rateMinor: rate.minor, currency: rate.currency, rateUnit: 'hour' });
  } catch {
    return 'Unavailable';
  }
}

/** Only an https LinkedIn address becomes a link. Anything else is shown as text. */
function isLinkedin(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value);
    return (
      protocol === 'https:' && (hostname === 'linkedin.com' || hostname.endsWith('.linkedin.com'))
    );
  } catch {
    return false;
  }
}

function CurrentDetails({ details }: { details: Review['details'] }) {
  if (details === null) {
    return (
      <section aria-labelledby="review-details">
        <h2 id="review-details" className="font-heading text-[1.375rem] leading-tight">
          Expert’s current details
        </h2>
        <p>Details aren’t available for this application.</p>
      </section>
    );
  }
  const { linkedinUrl } = details;
  return (
    <section aria-labelledby="review-details" className="flex flex-col gap-2">
      <h2 id="review-details" className="font-heading text-[1.375rem] leading-tight">
        Expert’s current details
      </h2>
      <p className="text-sm">
        These are the expert’s details now. They aren’t a saved copy from when they applied, and the
        expert can change them.
      </p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 [&_dt]:text-ink-muted">
        <dt>Country</dt>
        <dd>{details.countryCode ?? 'Not given'}</dd>
        <dt>Time zone</dt>
        <dd>{details.timezone ?? 'Not given'}</dd>
        <dt>Hours each week</dt>
        <dd>{details.weeklyHoursAvailable ?? 'Not given'}</dd>
        <dt>Expected rate</dt>
        <dd>{rateText(details.hourlyRate)}</dd>
        <dt>LinkedIn</dt>
        <dd>
          {linkedinUrl !== null && isLinkedin(linkedinUrl) ? (
            <a
              href={linkedinUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-sm underline decoration-brand-grey underline-offset-4 hover:decoration-ink"
            >
              {linkedinUrl}
            </a>
          ) : (
            (linkedinUrl ?? 'Not given')
          )}
        </dd>
      </dl>
    </section>
  );
}

function CvReview({
  applicationId,
  cv,
  onAccessLost,
}: {
  applicationId: string;
  cv: Review['cv'];
  onAccessLost: (message: string) => void;
}) {
  const { rpc } = usePrivateApi();
  const [failure, setFailure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ url: string; expiresInSeconds: number } | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (link === null) return;
    const timer = window.setTimeout(() => setLink(null), link.expiresInSeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [link]);

  async function open() {
    const signal = lifetime.current?.signal;
    if (busy || signal?.aborted) return;
    setBusy(true);
    setFailure(false);
    setLink(null);
    try {
      const reply = await rpc.files.viewApplicationCv.mutate({ applicationId }, { signal });
      const url = new URL(reply.url, window.location.origin);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid CV link');
      if (signal?.aborted) return;
      window.open(url.href, '_blank', 'noopener,noreferrer');
      setLink({ ...reply, url: url.href });
    } catch (error) {
      if (signal?.aborted) return;
      const problem = describeProblem(error);
      if (isLostAccess(problem)) onAccessLost(problem.message);
      else setFailure(true);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  const description = {
    available: null,
    no_cv: 'No CV was submitted.',
    missing: 'The submitted CV is missing.',
    erased: 'The submitted CV has been erased.',
  };
  return (
    <section aria-labelledby="review-cv" className="flex flex-col items-start gap-2">
      <h2 id="review-cv" className="font-heading text-[1.375rem] leading-tight">
        Submitted CV
      </h2>
      {cv === 'available' ? (
        <>
          <p className="text-sm">
            This is the CV sent with this application. It may be older than the expert’s newest CV.
          </p>
          <Button disabled={busy} onClick={() => void open()}>
            {busy ? 'Opening CV…' : 'Open CV'}
          </Button>
          {link && (
            <ButtonLink href={link.url} target="_blank" rel="noopener noreferrer">
              Open the CV link
            </ButtonLink>
          )}
          {failure && <p role="alert">We could not open the CV. Try again.</p>}
        </>
      ) : (
        <p>{description[cv]}</p>
      )}
    </section>
  );
}
