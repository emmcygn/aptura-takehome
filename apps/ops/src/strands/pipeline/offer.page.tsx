import {
  Button,
  ButtonLink,
  Card,
  ErrorState,
  Field,
  Form,
  formatPay,
  Input,
  Select,
  Textarea,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type Rpc = ReturnType<typeof usePrivateApi>['rpc'];
type Terms = Parameters<Rpc['onboarding']['sendOffer']['mutate']>[0]['terms'];
type Target = Awaited<ReturnType<Rpc['onboarding']['offerDefaults']['query']>>;
type Values = Record<
  'rate' | 'currency' | 'unit' | 'hours' | 'startsOn' | 'message' | 'days',
  string
>;

const UNITS = [
  { value: 'hour', label: 'Per hour' },
  { value: 'day', label: 'Per day' },
  { value: 'task', label: 'Per task' },
  { value: 'case', label: 'Per case' },
  { value: 'fixed', label: 'Fixed fee' },
] as const;

/** Refusals that prove this request saved no offer. Anything else needs checking. */
const REFUSALS: Record<string, string> = {
  invalid_input: 'Some of these terms are not valid. Check them, then review again.',
  offer_live:
    'This application already has an offer with different terms, or from someone else. Only one can be sent.',
  offer_expired: 'This application already had an offer, and it has expired.',
  project_not_active: 'The project must be active before you can send an offer.',
  project_offer_exists:
    'This expert already has an offer, agreement or assignment for this project, so another offer cannot be sent.',
  account_blocked: 'This expert cannot be sent an offer right now.',
  stale_state: 'This application has changed, so an offer cannot be sent. Reload the page.',
  rate_limited: 'Too many attempts. Wait a few minutes, then review again.',
  starts_before_expiry:
    'The start date is before the day this offer expires. The expert cannot accept once the start date has passed, so choose a start date on or after the day the offer expires.',
};

const DAY_MS = 86_400_000;

/**
 * The earliest start date the API accepts: the UTC date the offer expires on.
 * A start date that passed while the offer was open would leave it unacceptable.
 */
function earliestStart(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
}

/** The days the offer stays open, or the default while the field is not valid. */
function readDays(value: string): number {
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= 30 ? days : 7;
}

const GONE = [401, 403, 404, 410];
const isGone = (error: unknown) => GONE.includes(describeProblem(error).status ?? 0);

function readTerms(values: Values): { terms: Terms } | { error: string } {
  const unit = UNITS.find(({ value }) => value === values.unit);
  if (!/^\d{1,10}$/.test(values.rate) || Number(values.rate) > 2_147_483_647) {
    return { error: 'Enter the pay as a whole number of minor units.' };
  }
  if (!/^[A-Z]{3}$/.test(values.currency)) {
    return { error: 'Enter a three-letter currency code, such as GBP.' };
  }
  if (unit === undefined) return { error: 'Choose what the pay is for.' };
  const hours = values.hours === '' ? null : Number(values.hours);
  if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 168)) {
    return { error: 'Enter 1 to 168 hours per week, or leave it blank.' };
  }
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    return { error: 'Enter 1 to 30 days for the offer to stay open.' };
  }
  const earliest = earliestStart(days);
  if (values.startsOn !== '' && values.startsOn < earliest) {
    return {
      error: `Choose a start date on or after ${earliest}, the day this offer expires. The expert cannot accept once the start date has passed.`,
    };
  }
  const terms: Terms = {
    rateMinor: Number(values.rate),
    currency: values.currency,
    rateUnit: unit.value,
    hoursPerWeek: hours,
    startsOn: values.startsOn === '' ? null : values.startsOn,
    message: values.message.trim() === '' ? null : values.message.trim(),
    expiresInDays: days,
  };
  try {
    formatPay(terms);
  } catch {
    return { error: 'This currency is not supported.' };
  }
  return { terms };
}

const initialValues = ({ defaults }: Target): Values => ({
  rate: defaults === null || defaults.rateMinor === null ? '' : String(defaults.rateMinor),
  currency: defaults?.currency ?? '',
  unit: defaults?.rateUnit ?? '',
  hours: '',
  startsOn: '',
  message: '',
  days: '7',
});

/** A request that was started. It stays until the server gives a clear answer. */
type Attempt = { terms: Terms; state: 'sending' | 'unclear' };
const attemptKey = (applicationId: string) => ['offer-send', applicationId] as const;

function Terms({ target, terms }: { target: Target; terms: Terms }) {
  const rows: [string, string][] = [
    ['Expert', target.expertName],
    ['Job', target.jobTitle],
    ['Project', target.projectName ?? 'No project'],
    ['Pay', `${formatPay(terms)} (${terms.currency})`],
    ['Estimated hours per week', String(terms.hoursPerWeek ?? 'Not specified')],
    ['Start date', terms.startsOn ?? 'Not specified'],
    ['Offer stays open for', `${terms.expiresInDays ?? 7} days`],
    ['Message', terms.message ?? 'None'],
  ];
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-ink-muted">{label}</dt>
          <dd className="whitespace-pre-line wrap-anywhere">{value}</dd>
        </div>
      ))}
      {(terms.rateUnit === 'task' || terms.rateUnit === 'case') && (
        <p className="col-span-2 text-ink-muted">
          A rate per task or case is not a promise of how much work there will be.
        </p>
      )}
    </dl>
  );
}

function Editor({
  applicationId,
  target,
  refresh,
  onGone,
  sent,
  onSent,
}: {
  applicationId: string;
  target: Target;
  refresh: () => Promise<unknown>;
  onGone: () => void;
  /** Kept by the page, so it outlasts this form if reading the status again fails. */
  sent: boolean;
  onSent: () => void;
}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const key = attemptKey(applicationId);
  // Kept in this sign-in's cache, so leaving the page and coming back can't lose it.
  const [attempt, setShownAttempt] = useState(() => cache.getQueryData<Attempt>(key) ?? null);
  const [values, setValues] = useState(() => initialValues(target));
  const [review, setReview] = useState<Terms | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef(false);

  function keepAttempt(next: Attempt | null) {
    if (next === null) cache.removeQueries({ queryKey: key, exact: true });
    else {
      cache.setQueryDefaults(key, { gcTime: Infinity });
      cache.setQueryData(key, next);
    }
    setShownAttempt(next);
  }

  /** Sends, or checks an unclear result. The server only ever saves one offer. */
  async function send(terms: Terms) {
    // Checked straight away, before React can disable the button.
    if (running.current) return;
    running.current = true;
    const checking = cache.getQueryData<Attempt>(key) !== undefined;
    setProblem(null);
    keepAttempt({ terms, state: 'sending' });
    try {
      await scope.rpc.onboarding.sendOffer.mutate({ applicationId, terms });
      // An exact repeat returns the earlier offer even after it ended, so show what is saved.
      await refresh();
      keepAttempt(null);
      setReview(null);
      onSent();
    } catch (error) {
      const { reason, uncertain } = describeProblem(error);
      const refusal = uncertain || reason === undefined ? undefined : REFUSALS[reason];
      if (refusal !== undefined && !checking) {
        keepAttempt(null);
        setReview(null);
        setProblem(refusal);
        await refresh();
      } else {
        // A refused check says nothing about the first request, which may still arrive.
        keepAttempt({ terms, state: 'unclear' });
        if (isGone(error)) onGone();
        else if (refusal !== undefined) setProblem(refusal);
      }
    } finally {
      running.current = false;
    }
  }

  if (sent && target.offerStatus === 'sent') {
    return (
      <Card title="Offer sent">
        <p role="status">
          The offer to {target.expertName} has been sent. It appears on their Onboarding page.
        </p>
      </Card>
    );
  }
  if (attempt !== null) {
    return (
      <Card title={attempt.state === 'sending' ? 'Sending the offer' : 'We need to check this'}>
        <div className="flex flex-col items-start gap-4">
          <p role="status">
            {attempt.state === 'sending'
              ? 'Waiting for an answer. If you left this page while it was sending, check the result.'
              : 'We did not get a clear answer, so the offer may have been sent. Check the result with the same terms. If it was not saved, this sends it. It can never create a second offer.'}
          </p>
          {problem !== null && <p role="alert">{problem}</p>}
          <Terms target={target} terms={attempt.terms} />
          <Button loadingLabel="Checking…" onClick={() => send(attempt.terms)}>
            Check the result
          </Button>
        </div>
      </Card>
    );
  }
  if (target.offerStatus !== null) {
    return (
      <Card title="This application already has an offer">
        <p role="status">
          {sent && 'No new offer was sent. '}Its status is: {target.offerStatus}. Only one offer can
          be sent.
        </p>
      </Card>
    );
  }
  if (target.applicationStatus !== 'passed') {
    return (
      <Card title="You cannot send an offer yet">
        {problem !== null && <p role="alert">{problem}</p>}
        <p>You can only send an offer once the application has passed.</p>
      </Card>
    );
  }
  if (review !== null) {
    return (
      <Card title="Review the offer">
        <div className="flex flex-col gap-4">
          <p>
            Check everything. After you send it, you cannot change it, withdraw it or send another.
            The expert will also see the project’s required tests.
          </p>
          <Terms target={target} terms={review} />
          <div className="flex flex-wrap gap-3">
            <Button onClick={() => setReview(null)}>Change the terms</Button>
            <Button variant="primary" loadingLabel="Sending…" onClick={() => send(review)}>
              Send offer
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  const set = (name: keyof Values) => (event: { target: { value: string } }) =>
    setValues((current) => ({ ...current, [name]: event.target.value }));
  const minStart = earliestStart(readDays(values.days));
  return (
    <Form
      onSubmit={() => {
        const result = readTerms(values);
        setProblem('error' in result ? result.error : null);
        if ('terms' in result) setReview(result.terms);
      }}
    >
      <Card title={`Offer for ${target.expertName}`}>
        <div className="flex flex-col gap-4">
          <p>
            {target.jobTitle} · {target.projectName ?? 'No project'}
          </p>
          <p>Advertised pay: {formatPay(target.pay)}</p>
          <Field
            label="Pay, in minor units"
            hint="For example, 5000 means 50.00 in pounds or dollars."
            required
          >
            <Input inputMode="numeric" value={values.rate} onChange={set('rate')} />
          </Field>
          <Field label="Currency" hint="Three capital letters, such as GBP." required>
            <Input maxLength={3} value={values.currency} onChange={set('currency')} />
          </Field>
          <Field label="Pay is for" required>
            <Select
              value={values.unit}
              placeholder="Choose one"
              options={[...UNITS]}
              onChange={set('unit')}
            />
          </Field>
          <Field label="Estimated hours per week" optional>
            <Input inputMode="numeric" value={values.hours} onChange={set('hours')} />
          </Field>
          <Field
            label="Start date"
            hint={`On or after ${minStart}, the day the offer expires. The expert cannot accept once the start date has passed.`}
            optional
          >
            <Input type="date" min={minStart} value={values.startsOn} onChange={set('startsOn')} />
          </Field>
          <Field label="Message to the expert" optional>
            <Textarea rows={4} maxLength={2000} value={values.message} onChange={set('message')} />
          </Field>
          <Field label="Days the offer stays open" hint="1 to 30." required>
            <Input inputMode="numeric" value={values.days} onChange={set('days')} />
          </Field>
          {problem !== null && (
            <p role="alert" className="font-medium text-danger">
              {problem}
            </p>
          )}
          <Button type="submit" variant="primary" className="self-start">
            Review offer
          </Button>
        </div>
      </Card>
    </Form>
  );
}

function Offer({ applicationId }: { applicationId: string }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const [lost, setLost] = useState(false);
  const [sent, setSent] = useState(false);
  const key = ['onboarding', 'offerDefaults', applicationId] as const;
  const target = useQuery({
    ...scope.query(key, (rpc, signal) =>
      rpc.onboarding.offerDefaults.query({ applicationId }, { signal }),
    ),
    enabled: !lost,
    // Always read it again, so an old copy never decides whether an offer can be sent.
    gcTime: 0,
  });
  if (lost || (target.isError && isGone(target.error))) {
    return (
      <ErrorState
        title="This application is unavailable"
        message="Check the link, or open it from Experts in review."
      />
    );
  }
  // Send worked, but reading the status again failed, so don't leave ops thinking it didn't.
  if (target.isError && sent) {
    return (
      <Card title="Offer sent">
        <p role="status">The offer was sent, but we couldn’t load its status. Reload the page.</p>
      </Card>
    );
  }
  if (target.isError) {
    return (
      <ErrorState
        message={describeProblem(target.error).message}
        onRetry={() => target.refetch()}
      />
    );
  }
  if (target.data === undefined) return <p role="status">Loading the application…</p>;
  return (
    <Editor
      applicationId={applicationId}
      target={target.data}
      refresh={() => target.refetch()}
      onGone={() => {
        setLost(true);
        cache.removeQueries({ queryKey: key, exact: true });
      }}
      sent={sent}
      onSent={() => setSent(true)}
    />
  );
}

export default function Page({ params }: PageProps) {
  const applicationId = params['applicationId'] ?? '';
  const valid = UUID.test(applicationId);
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <ButtonLink
        href={valid ? `/applicants/${applicationId}` : '/applicants'}
        className="self-start"
      >
        {valid ? 'Back to the application' : 'Back to experts in review'}
      </ButtonLink>
      {valid ? (
        <Offer key={applicationId} applicationId={applicationId} />
      ) : (
        <ErrorState title="This application is unavailable" message="Check the link." />
      )}
    </div>
  );
}
