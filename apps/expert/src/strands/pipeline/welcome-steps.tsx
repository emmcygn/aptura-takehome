import { Badge, Button, Field, Form, Input, RadioGroup, Select, Textarea } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { usePrivateApi } from '../../router';
import type { createApi } from '../../trpc';
import { detailsKey, privateQuery, useAccess } from './access';
import { problemText } from './application-text';
import { countryOptions, guessCountry, guessTimeZone } from './countries';
import { CvUpload } from './cv-upload';
import { contactPreferencesKey } from './relationship-cards';

type Api = ReturnType<typeof createApi>;
export type Status = Awaited<ReturnType<Api['onboarding']['status']['query']>>;
type Review = Awaited<ReturnType<Api['profiles']['cvReview']['query']>>;
type Frequency = 'any' | 'weekly_digest' | 'matching_only';
type Heading = RefObject<HTMLHeadingElement | null>;

const cvReviewKey = ['pipeline', 'welcome', 'cv-review'] as const;
const termsKey = ['pipeline', 'welcome', 'terms'] as const;
const myTermsKey = ['pipeline', 'welcome', 'my-terms'] as const;
const meKey = ['pipeline', 'welcome', 'me'] as const;

/** A short CV pasted as text is still read, but less than this is almost certainly not a CV. */
const MIN_PASTE = 80;

function StepHeading({
  heading,
  id,
  children,
}: {
  heading: Heading;
  id: string;
  children: string;
}) {
  return (
    <h2 id={id} ref={heading} tabIndex={-1} className="font-heading text-2xl focus:outline-none">
      {children}
    </h2>
  );
}

/* ---- Step 1: the CV ---- */

export function CvStep({
  heading,
  hasCv,
  onNext,
  onSkip,
}: {
  heading: Heading;
  hasCv: boolean;
  onNext: () => void;
  onSkip: () => void;
}) {
  const [how, setHow] = useState<'file' | 'paste'>('file');
  const [text, setText] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pasted, setPasted] = useState<File | null>(null);
  const [saved, setSaved] = useState(false);
  const next = useRef<HTMLButtonElement>(null);
  const cache = useQueryClient();

  useEffect(() => {
    if (saved) next.current?.focus();
  }, [saved]);

  function usePasted() {
    const trimmed = text.trim();
    if (trimmed.length < MIN_PASTE) {
      setPasteError('Paste a little more: your roles, where you worked and what you know.');
      return;
    }
    setPasteError(null);
    setPasted(new File([trimmed], 'pasted-cv.txt', { type: 'text/plain' }));
  }

  const done = saved || hasCv;
  return (
    <section aria-labelledby="welcome-cv-heading" className="flex min-w-0 flex-col gap-4">
      <StepHeading heading={heading} id="welcome-cv-heading">
        Add your CV
      </StepHeading>
      <p>
        We read it to suggest your headline, field and skills. You check each one before it’s saved,
        and you can move on while we read.
      </p>
      {hasCv && !saved && (
        <p role="status">You already have a CV saved. Upload a new one only to replace it.</p>
      )}
      <RadioGroup
        label="How would you like to add it?"
        value={how}
        onValueChange={setHow}
        options={[
          { value: 'file', label: 'Upload a file', hint: 'PDF, Word or plain text' },
          { value: 'paste', label: 'Paste the text' },
        ]}
      />
      {how === 'paste' && (
        <div className="flex flex-col gap-2">
          <Field
            label="Your CV as text"
            hint="Copy it from your CV or LinkedIn profile."
            error={pasteError ?? undefined}
          >
            <Textarea rows={8} value={text} onChange={(event) => setText(event.target.value)} />
          </Field>
          <div>
            <Button onClick={usePasted}>Use this text</Button>
          </div>
        </div>
      )}
      <CvUpload
        pasted={pasted}
        onAttached={() => {
          setSaved(true);
          void cache.invalidateQueries({ queryKey: detailsKey });
          void cache.invalidateQueries({ queryKey: cvReviewKey });
        }}
      />
      {saved && (
        <p role="status">
          Your CV is saved. We’re reading it now, so carry on. We’ll fill in what we find.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {done ? (
          <Button ref={next} variant="primary" onClick={onNext}>
            Next: your details
          </Button>
        ) : (
          <>
            <Button onClick={onSkip}>Skip for now</Button>
            <p className="text-sm text-ink-muted">
              You can add it later from Home. You’ll need a CV before you can apply.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

/* ---- Step 2: the details ---- */

type Values = {
  legalName: string;
  phone: string;
  countryCode: string;
  timezone: string;
  domain: string;
  headline: string;
  weeklyHours: string;
  frequency: Frequency;
};
type Errors = Partial<Record<keyof Values, string>>;

function validate(values: Values): Errors {
  const errors: Errors = {};
  const name = values.legalName.trim();
  if (name.length === 0 || name.length > 160) errors.legalName = 'Enter your full legal name.';
  if (
    values.phone.trim() !== '' &&
    ((values.phone.match(/[0-9]/g) ?? []).length < 5 || values.phone.trim().length > 40)
  )
    errors.phone = 'Enter a phone number with at least 5 digits.';
  if (values.countryCode === '') errors.countryCode = 'Choose your country.';
  if (values.timezone === '') errors.timezone = 'Choose your time zone.';
  if (values.domain === '') errors.domain = 'Choose the field you know best.';
  const headline = values.headline.trim();
  if (headline.length < 2 || headline.length > 160)
    errors.headline = 'Add a short headline, such as “Clinical pharmacologist”.';
  const hours = values.weeklyHours.trim();
  if (!/^\d{1,3}$/.test(hours) || Number(hours) > 168)
    errors.weeklyHours = 'Enter a whole number of hours, from 0 to 168.';
  return errors;
}

const openSuggestion = (review: Review | undefined, field: string) =>
  review?.state === 'ready'
    ? review.suggestions.find((item) => item.field === field && item.status === 'open')
    : undefined;

const isReading = (review: Review | undefined) =>
  review === undefined || review.state === 'waiting' || review.state === 'no_cv';

export function DetailsStep({
  heading,
  hasCv,
  onBack,
  onSaved,
}: {
  heading: Heading;
  hasCv: boolean;
  onBack: () => void;
  onSaved: () => Promise<void>;
}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const access = useAccess();
  const read = <T,>(key: readonly unknown[], run: (rpc: Api, signal: AbortSignal) => Promise<T>) =>
    privateQuery(scope, cache, key, run);

  const details = useQuery(
    read(detailsKey, (rpc, signal) => rpc.experts.myDetails.query(undefined, { signal })),
  );
  const me = useQuery(read(meKey, (rpc, signal) => rpc.auth.me.query(undefined, { signal })));
  const terms = useQuery({
    ...read(termsKey, (rpc, signal) => rpc.profiles.listTerms.query(undefined, { signal })),
    staleTime: Infinity,
  });
  const mine = useQuery({
    ...read(myTermsKey, (rpc, signal) => rpc.profiles.getMine.query(undefined, { signal })),
    gcTime: 0,
  });
  const preferences = useQuery(
    read(contactPreferencesKey, (rpc, signal) =>
      rpc.experts.myContactPreferences.query(undefined, { signal }),
    ),
  );
  // While the CV is being read, ask again every few seconds, for up to about two minutes.
  const review = useQuery({
    ...read(cvReviewKey, (rpc, signal) => rpc.profiles.cvReview.query(undefined, { signal })),
    enabled: hasCv,
    retry: false,
    refetchInterval: (query) =>
      isReading(query.state.data) && query.state.dataUpdateCount < 30 ? 4_000 : false,
  });

  const zones = useMemo(() => {
    const names = Intl.supportedValuesOf('timeZone');
    return names.includes('UTC') ? names : ['UTC', ...names];
  }, []);
  const countries = useMemo(countryOptions, []);
  const [values, setValues] = useState<Values>(() => ({
    legalName: '',
    phone: '',
    countryCode: guessCountry(),
    timezone: guessTimeZone(zones),
    domain: '',
    headline: '',
    weeklyHours: '',
    frequency: 'any',
  }));
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const touched = useRef(new Set<keyof Values>());
  const set = (key: keyof Values) => (value: string) => {
    touched.current.add(key);
    setValues((now) => ({ ...now, [key]: value }));
  };
  /** Fills a field from what's saved or suggested, unless the expert has typed in it. */
  const fill = (key: keyof Values, value: string | null | undefined) => {
    if (value === null || value === undefined || value === '' || touched.current.has(key)) return;
    setValues((now) => (now[key] === value ? now : { ...now, [key]: value }));
  };

  // What's already saved comes first.
  useEffect(() => {
    const saved = details.data?.details;
    if (saved === undefined) return;
    fill('legalName', saved.legalName);
    fill('phone', saved.phone);
    fill('countryCode', saved.countryCode);
    fill('timezone', saved.timezone);
    fill(
      'weeklyHours',
      saved.weeklyHoursAvailable === null ? null : String(saved.weeklyHoursAvailable),
    );
  }, [details.data]);
  useEffect(() => {
    if (details.data?.details.legalName == null) fill('legalName', me.data?.user?.fullName);
  }, [me.data, details.data]);
  useEffect(() => {
    fill('domain', mine.data?.profile.values.domains[0]?.value);
  }, [mine.data]);
  useEffect(() => {
    if (preferences.data) fill('frequency', preferences.data.frequency);
  }, [preferences.data]);

  // Then what we read from the CV.
  const domainOptions = terms.data?.domains ?? [];
  const label = (term: string) => terms.data?.labels?.[term] ?? term;
  const suggestedHeadline = openSuggestion(review.data, 'headline')?.items[0]?.value;
  const suggestedDomain = openSuggestion(review.data, 'domains')
    ?.items.map((item) => item.value)
    .find((value): value is string => typeof value === 'string' && domainOptions.includes(value));
  useEffect(() => {
    if (typeof suggestedHeadline === 'string') fill('headline', suggestedHeadline.slice(0, 160));
    if (suggestedDomain !== undefined) fill('domain', suggestedDomain);
  }, [suggestedHeadline, suggestedDomain]);

  const skills = openSuggestion(review.data, 'skills');
  const [skillsState, setSkillsState] = useState<'open' | 'adding' | 'added' | 'failed'>('open');
  async function acceptSkills() {
    if (skills === undefined || review.data === undefined) return;
    setSkillsState('adding');
    try {
      await access.action(
        scope
          .forWrite(() => {})
          .profiles.decideCvSuggestion.mutate({
            suggestionId: skills.id,
            expectedRevision: review.data.revision,
            decision: 'accept',
          }),
      );
      setSkillsState('added');
      void mine.refetch();
    } catch {
      setSkillsState('failed');
      void review.refetch();
    }
  }

  async function submit() {
    const found = validate(values);
    setErrors(found);
    setProblem(null);
    if (Object.keys(found).length > 0) return;
    const write = scope.forWrite(() => {});
    try {
      await access.action(
        write.experts.saveWelcomeDetails.mutate({
          legalName: values.legalName.trim(),
          phone: values.phone.trim() || null,
          countryCode: values.countryCode,
          timezone: values.timezone,
          weeklyHoursAvailable: Number(values.weeklyHours.trim()),
          headline: values.headline.trim(),
        }),
      );
      // The field goes on the profile the same way as adding it on the Profile page.
      const current = await access.action(scope.rpc.profiles.getMine.query());
      const has = (list: { value: string }[]) => list.some((tag) => tag.value === values.domain);
      if (!has(current.profile.values.domains)) {
        await access.action(
          write.profiles.addTerm.mutate({
            expectedRevision: current.profile.revision,
            field: 'domains',
            tag: values.domain,
            shown: has(current.removed.domains) ? 'removed' : 'none',
          }),
        );
      }
      const saved = preferences.data ?? {
        channels: ['email' as const],
        topics: ['new_projects' as const, 'bring_back' as const, 'reminders' as const],
        frequency: 'any' as const,
      };
      await access.action(
        write.experts.saveMyContactPreferences.mutate({
          channels: saved.channels,
          topics: saved.topics,
          frequency: values.frequency,
        }),
      );
      void cache.invalidateQueries({ queryKey: detailsKey });
      void cache.invalidateQueries({ queryKey: contactPreferencesKey });
      await onSaved();
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  const errorCount = Object.keys(errors).length;
  return (
    <section aria-labelledby="welcome-details-heading" className="flex min-w-0 flex-col gap-4">
      <StepHeading heading={heading} id="welcome-details-heading">
        Your details
      </StepHeading>
      <p>Only what we need to match you with projects and pay you. Everything else can wait.</p>
      {hasCv && isReading(review.data) && review.data?.state !== 'no_cv' && (
        <p role="status" className="text-sm text-ink-muted">
          We’re still reading your CV. We’ll fill in your headline and field when it’s done.
        </p>
      )}
      {skills !== undefined && skillsState !== 'added' && (
        <div className="flex flex-col gap-2 rounded-xl border border-line bg-subtle p-card">
          <p className="font-medium">Skills we found in your CV</p>
          <ul role="list" className="flex flex-wrap gap-2">
            {skills.items.map((item) => (
              <li key={String(item.value)}>
                <Badge>{item.label ?? String(item.value)}</Badge>
              </li>
            ))}
          </ul>
          <div>
            <Button onClick={acceptSkills} loading={skillsState === 'adding'}>
              {`Add all ${skills.items.length} skills`}
            </Button>
          </div>
          {skillsState === 'failed' && (
            <p role="alert" className="font-medium text-danger">
              We couldn’t add them just now. You can add skills on your Profile later.
            </p>
          )}
        </div>
      )}
      {skillsState === 'added' && <p role="status">Skills added to your profile.</p>}
      <Form onSubmit={submit} aria-label="Your details" className="min-w-0 max-w-xl">
        {errorCount > 0 && (
          <p role="alert" className="font-medium text-danger">
            {errorCount === 1
              ? 'Check the field marked below.'
              : `Check the ${errorCount} fields marked below.`}
          </p>
        )}
        <Field label="Full legal name" required error={errors.legalName}>
          <Input
            value={values.legalName}
            autoComplete="name"
            onChange={(event) => set('legalName')(event.target.value)}
          />
        </Field>
        <Field
          label="Headline"
          hint="Your role in a few words, as a client would see it."
          required
          error={errors.headline}
        >
          <Input
            value={values.headline}
            maxLength={160}
            onChange={(event) => set('headline')(event.target.value)}
          />
        </Field>
        <Field label="Main field" required error={errors.domain}>
          <Select
            value={values.domain}
            placeholder={terms.isPending ? 'Loading fields…' : 'Choose a field'}
            options={domainOptions.map((term) => ({ value: term, label: label(term) }))}
            onChange={(event) => set('domain')(event.target.value)}
          />
        </Field>
        <div className="grid min-w-0 gap-stack sm:grid-cols-2">
          <Field label="Country" required error={errors.countryCode}>
            <Select
              value={values.countryCode}
              placeholder="Choose a country"
              autoComplete="country"
              options={countries}
              onChange={(event) => set('countryCode')(event.target.value)}
            />
          </Field>
          <Field label="Time zone" required error={errors.timezone}>
            <Select
              value={values.timezone}
              placeholder="Choose a time zone"
              options={zones.map((zone) => ({ value: zone, label: zone }))}
              onChange={(event) => set('timezone')(event.target.value)}
            />
          </Field>
        </div>
        <div className="grid min-w-0 gap-stack sm:grid-cols-2">
          <Field
            label="Hours a week"
            hint="Roughly how many you could give."
            required
            error={errors.weeklyHours}
          >
            <Input
              inputMode="numeric"
              value={values.weeklyHours}
              onChange={(event) => set('weeklyHours')(event.target.value)}
            />
          </Field>
          <Field
            label="Phone number"
            hint="Optional for now. You’ll need it when you apply."
            error={errors.phone}
          >
            <Input
              type="tel"
              autoComplete="tel"
              value={values.phone}
              onChange={(event) => set('phone')(event.target.value)}
            />
          </Field>
        </div>
        <RadioGroup
          label="How often can we email you about new projects?"
          hint="Offers, pay and your account always reach you. Change this any time on Profile."
          value={values.frequency}
          onValueChange={(frequency) => set('frequency')(frequency)}
          options={[
            { value: 'any', label: 'Whenever there’s something for me' },
            { value: 'weekly_digest', label: 'At most once a week' },
            { value: 'matching_only', label: 'Only for projects that match my skills' },
          ]}
        />
        {problem !== null && (
          <p role="alert" className="font-medium text-danger">
            {problem}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" variant="primary" loadingLabel="Saving…">
            {hasCv ? 'Save and finish' : 'Save details'}
          </Button>
          <Button onClick={onBack}>Back to your CV</Button>
        </div>
      </Form>
    </section>
  );
}
