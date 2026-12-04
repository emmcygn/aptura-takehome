import { Button, ErrorState, Field, Form, formatPay, Input, Select } from '@aptura/ui';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { DetailsNotice } from './data-notice';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import {
  detailsKey,
  EnsureGate,
  isLostAccess,
  privateQuery,
  untilStopped,
  useAccess,
} from './access';
import {
  anySubmitMarker,
  beginSharedWrite,
  isDefiniteRefusal,
  SAVE_REFUSALS,
  useAccountSubmitLock,
} from './submit-locks';

export { detailsKey };
const MAX_MINOR = 2_147_483_647;

/**
 * A yes/no marker that a details save was uncertain, and nothing else: no values, not even a
 * hash. It lives in this sign-in's query client (`trpc.ts` makes one per scope, `session.ts`
 * disposes and clears it when the sign-in or account changes), separately for each account.
 * It must outlive the form, so it is kept forever (`gcTime`) and not in the form. Its key does
 * not start with any key that the pages remove when access is lost. A full reload forgets it.
 */
const uncertainKey = (accountId: string) =>
  ['experts', 'details-save-uncertain', accountId] as const;
function rememberUncertain(cache: QueryClient, accountId: string) {
  cache.setQueryDefaults(uncertainKey(accountId), { gcTime: Infinity });
  cache.setQueryData(uncertainKey(accountId), true);
}
/** For the page too: it must stay blocked even while the form is not on screen to say so. */
export const hasUncertain = (cache: QueryClient, accountId: string) =>
  cache.getQueryData(uncertainKey(accountId)) === true;
const forgetUncertain = (cache: QueryClient, accountId: string) =>
  cache.removeQueries({ queryKey: uncertainKey(accountId), exact: true });

type Values = {
  legalName: string;
  phone: string;
  countryCode: string;
  timezone: string;
  linkedinUrl: string;
  weeklyHours: string;
  rateAmount: string;
  rateCurrency: string;
};
type Errors = Partial<Record<keyof Values, string>>;
type Saved = {
  details: {
    legalName: string | null;
    phone: string | null;
    countryCode: string | null;
    timezone: string | null;
    linkedinUrl: string | null;
    weeklyHoursAvailable: number | null;
    hourlyRate: { minor: number; currency: string } | null;
  };
  cv: { fileId: string | null; uploadedAt: string | null };
};
export type ShownCv = Saved['cv'];

function zones(saved: string | null): string[] {
  const names = Intl.supportedValuesOf('timeZone');
  const extra = ['UTC', ...(saved === null ? [] : [saved])].filter((zone) => !names.includes(zone));
  return [...new Set([...extra, ...names])];
}

function fromSaved({ details }: Saved): Values {
  return {
    legalName: details.legalName ?? '',
    phone: details.phone ?? '',
    countryCode: details.countryCode ?? '',
    timezone: details.timezone ?? '',
    linkedinUrl: details.linkedinUrl ?? '',
    weeklyHours: details.weeklyHoursAvailable === null ? '' : String(details.weeklyHoursAvailable),
    rateAmount: details.hourlyRate === null ? '' : String(details.hourlyRate.minor),
    rateCurrency: details.hourlyRate?.currency ?? '',
  };
}

/** The details exactly as the API receives them: trimmed, with empty optional values as null. */
export type Sent = {
  legalName: string;
  phone: string;
  countryCode: string;
  timezone: string;
  linkedinUrl: string | null;
  weeklyHoursAvailable: number;
  hourlyRate: { minor: number; currency: string } | null;
};

function toInput(values: Values): Sent {
  const amount = values.rateAmount.trim();
  const link = values.linkedinUrl.trim();
  return {
    legalName: values.legalName.trim(),
    phone: values.phone.trim(),
    countryCode: values.countryCode.trim(),
    timezone: values.timezone,
    linkedinUrl: link === '' ? null : link,
    weeklyHoursAvailable: Number(values.weeklyHours),
    hourlyRate:
      amount === '' ? null : { minor: Number(amount), currency: values.rateCurrency.trim() },
  };
}

/** True only when every field, including the optional ones, is exactly the same. */
function sameDetails(a: Sent, b: Saved['details']): boolean {
  return (
    a.legalName === b.legalName &&
    a.phone === b.phone &&
    a.countryCode === b.countryCode &&
    a.timezone === b.timezone &&
    a.linkedinUrl === b.linkedinUrl &&
    a.weeklyHoursAvailable === b.weeklyHoursAvailable &&
    a.hourlyRate?.minor === b.hourlyRate?.minor &&
    a.hourlyRate?.currency === b.hourlyRate?.currency
  );
}

/** What the amount and currency say the rate is, or null if they do not make sense yet. */
function ratePreview(amount: string, currency: string): string | null {
  if (!/^\d{1,10}$/.test(amount.trim()) || !/^[A-Z]{3}$/.test(currency.trim())) return null;
  try {
    return formatPay({ rateMinor: Number(amount), currency: currency.trim(), rateUnit: 'hour' });
  } catch {
    return null;
  }
}

function isLinkedin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      (url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com'))
    );
  } catch {
    return false;
  }
}

/** The same limits the API applies, so most mistakes are caught before sending. */
function validate(values: Values, zoneNames: readonly string[]): Errors {
  const errors: Errors = {};
  const name = values.legalName.trim();
  if (name.length < 1 || name.length > 160)
    errors.legalName = 'Enter your legal name (up to 160 characters).';
  const phone = values.phone.trim();
  if (phone.length < 5 || phone.length > 40 || (phone.match(/[0-9]/g) ?? []).length < 5) {
    errors.phone = 'Enter a phone number with 5 to 40 characters, including at least 5 digits.';
  }
  if (!/^[A-Z]{2}$/.test(values.countryCode.trim())) {
    errors.countryCode = 'Enter a two-letter country code, such as GB.';
  }
  if (!zoneNames.includes(values.timezone)) errors.timezone = 'Choose a time zone from the list.';
  const link = values.linkedinUrl.trim();
  if (link !== '' && (link.length > 300 || !isLinkedin(link))) {
    errors.linkedinUrl = 'Enter an https://linkedin.com link, or leave this blank.';
  }
  if (!/^\d{1,3}$/.test(values.weeklyHours.trim()) || Number(values.weeklyHours) > 168) {
    errors.weeklyHours = 'Enter a whole number of hours from 0 to 168.';
  }
  const amount = values.rateAmount.trim();
  const currency = values.rateCurrency.trim();
  if (amount !== '' || currency !== '') {
    if (amount === '' || currency === '') {
      const message = 'Enter both a currency and an amount, or leave both blank.';
      errors.rateAmount = amount === '' ? message : undefined;
      errors.rateCurrency = currency === '' ? message : undefined;
    }
    if (amount !== '' && (!/^\d{1,10}$/.test(amount) || Number(amount) > MAX_MINOR)) {
      errors.rateAmount = 'Enter a whole number of minor units, such as 9500.';
    }
    if (currency !== '' && !/^[A-Z]{3}$/.test(currency)) {
      errors.rateCurrency = 'Enter a three-letter currency code, such as GBP.';
    }
    if (!errors.rateAmount && !errors.rateCurrency && ratePreview(amount, currency) === null) {
      errors.rateCurrency = 'This currency is not supported.';
    }
  }
  return errors;
}

const serverMessages: Readonly<Partial<Record<string, string>>> = {
  account_blocked:
    'Your account cannot be changed right now. experts@aptura.example is a demo placeholder and is not monitored.',
  invalid_input: 'The server did not accept some of these details. Check each field and try again.',
};

/**
 * `saving`: a request is running. `unconfirmed`: a save may have reached the server, but we do
 * not know what it saved. Both mean the saved details cannot be trusted yet.
 */
export type SaveState = 'idle' | 'saving' | 'unconfirmed';

type Callbacks = {
  onSaved?: (() => void) | undefined;
  /**
   * Called with true while the fields may differ from what the server has: typed but not saved,
   * or a save that failed. It says false again when the form goes away.
   */
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  /** Called with where the latest save stands. It says `idle` when the form goes away. */
  onSaveStateChange?: ((state: SaveState) => void) | undefined;
  /** True while the page is doing something that must not meet a change or a save. */
  locked?: boolean | undefined;
  /** The same lock, read at the moment a save starts, before the screen shows `locked`. */
  lockRef?: { readonly current: boolean } | undefined;
  /**
   * Called with the details in the fields, as the API would receive them. It gives null when
   * they are not saved, are not valid or are not on the screen. A read in the background never
   * changes the fields, so it never changes this.
   */
  onShownChange?: ((details: Sent | null) => void) | undefined;
  /** Called with the CV from the same read that filled the fields, each time they are filled. */
  onCvLoaded?: ((cv: ShownCv) => void) | undefined;
};

/**
 * The expert's personal details, saved as one form. Loads what is saved, keeps what the
 * expert typed after any error, and cannot be submitted twice at once. A later refresh
 * that fails keeps the form, unless the expert has lost access (see `access.tsx`).
 */
export function DetailsForm(props: Callbacks) {
  return (
    <EnsureGate
      title="Could not load your details"
      message="You can no longer see these details. Try again to load them."
    >
      <LoadedForm {...props} />
    </EnsureGate>
  );
}

const readDetails = (scope: ReturnType<typeof usePrivateApi>, cache: QueryClient) =>
  privateQuery(scope, cache, detailsKey, (rpc, signal) =>
    rpc.experts.myDetails.query(undefined, { signal }),
  );

function LoadedForm(props: Callbacks) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const details = useQuery(readDetails(scope, cache));
  if (details.isPending) return <p role="status">Loading your details…</p>;
  if (details.isError && details.data === undefined) {
    return (
      <ErrorState
        title="Could not load your details"
        message={describeProblem(details.error).message}
        onRetry={() => details.refetch()}
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {details.isError && (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p>We could not check for newer details. What you typed is still here.</p>
          <Button variant="secondary" onClick={() => details.refetch()}>
            Check again
          </Button>
        </div>
      )}
      <DetailsFields {...props} saved={details.data} />
    </div>
  );
}

function DetailsFields({
  saved,
  onSaved,
  onDirtyChange,
  onSaveStateChange,
  locked,
  lockRef,
  onShownChange,
  onCvLoaded,
}: Callbacks & { saved: Saved }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const access = useAccess();
  const accountId = usePrivateAccountId();
  // Another Submit may be about to use these details, on this page or another. While one is not
  // settled nothing here may change, whatever the page above says.
  const submitting = useAccountSubmitLock(cache, accountId);
  const lockedNow = locked === true || submitting;
  // An earlier form of this sign-in lost a save, and its values are gone. Nothing here can match
  // a read to it, so only a save that works can clear it.
  const blind = useRef(hasUncertain(cache, accountId));
  const [values, setValues] = useState<Values>(() => fromSaved(saved));
  // What the server last accepted. Typing during a save must not count as saved.
  const [baseline, setBaseline] = useState<Values>(values);
  const [saveState, setSaveState] = useState<SaveState>(blind.current ? 'unconfirmed' : 'idle');
  // A save failed, so the fields cannot be called saved until they are edited again or saved.
  const [failedSave, setFailedSave] = useState(blind.current);
  const dirty =
    failedSave ||
    (Object.keys(values) as (keyof Values)[]).some((key) => values[key] !== baseline[key]);
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const active = useRef<AbortController | null>(null);
  // Counts saves and checks, so a slower, older one cannot overrule a newer one.
  const turn = useRef(0);
  const alive = useRef(true);
  const zoneNames = useRef(zones(saved.details.timezone)).current;

  // What each save with no clear answer sent. Kept only in this form's memory: not in storage,
  // a URL or a log. Hiding the page (`Activity`) runs effect clean-up but keeps this memory, and
  // it must, so these are NOT cleared by clean-up. A real unmount frees them. A new session or
  // account gets a new scope, and `session.ts` gives it a new revision, which `router.tsx` uses
  // as the key of the whole private app. So this form is rebuilt and never meets another
  // account's saves.
  const unresolved = useRef<Sent[]>([]);
  const activeSent = useRef<Sent | null>(null);

  useEffect(() => {
    return () => {
      turn.current += 1;
      // A stopped save may or may not have reached the server.
      if (active.current) {
        active.current.abort();
        active.current = null;
        if (activeSent.current) unresolved.current.push(activeSent.current);
        rememberUncertain(cache, accountId);
        setFailedSave(true);
        setSaveState('unconfirmed');
      }
    };
  }, [scope]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    onSaveStateChange?.(saveState);
  }, [saveState, onSaveStateChange]);

  // What Submit may send. It is set with the screen, so the page never holds older values.
  useLayoutEffect(() => {
    const valid = !Object.values(validate(values, zoneNames)).some(Boolean);
    onShownChange?.(valid && !dirty && saveState === 'idle' ? toInput(values) : null);
    return () => onShownChange?.(null);
  }, [values, dirty, saveState, zoneNames, onShownChange]);
  const firstCv = useRef(saved.cv).current;
  useLayoutEffect(() => {
    onCvLoaded?.(firstCv);
  }, [firstCv, onCvLoaded]);

  // When this goes away nothing is left to lose. Use the latest callbacks, and only on unmount.
  const latest = useRef({ onDirtyChange, onSaveStateChange });
  useEffect(() => {
    latest.current = { onDirtyChange, onSaveStateChange };
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      latest.current.onDirtyChange?.(false);
      latest.current.onSaveStateChange?.('idle');
    };
  }, []);

  /** Read as each change or save starts, because the screen may not have caught up. */
  const isLocked = () =>
    locked === true || lockRef?.current === true || anySubmitMarker(cache, accountId);

  const set = (key: keyof Values) => (value: string) => {
    if (isLocked()) return;
    setDone(false);
    setFailedSave(false);
    setValues((current) => ({ ...current, [key]: value }));
  };

  /**
   * Asks the server what it has now. A read only proves anything when exactly one save is
   * unresolved and the read is exactly what that save sent. An older or different read could just
   * mean the lost save is still running. Typed text is never replaced.
   */
  async function check() {
    const mine = (turn.current += 1);
    try {
      await cache.cancelQueries({ queryKey: detailsKey, exact: true });
      if (access.isStale()) return;
      const fresh = await cache.fetchQuery({ ...readDetails(scope, cache), staleTime: 0 });
      if (access.isStale()) return;
      if (!alive.current || turn.current !== mine || active.current || blind.current) return;
      const [only, ...others] = unresolved.current;
      if (only === undefined || others.length > 0 || !sameDetails(only, fresh.details)) return;
      unresolved.current = [];
      forgetUncertain(cache, accountId);
      setBaseline(fromSaved(fresh));
      setFailedSave(false);
      setSaveState('idle');
    } catch {
      // Still not known. Saving again is the way forward.
    }
  }

  async function submit() {
    if (active.current || isLocked()) return;
    const found = validate(values, zoneNames);
    setErrors(found);
    setProblem(null);
    setDone(false);
    if (Object.values(found).some(Boolean)) return;
    const controller = new AbortController();
    active.current = controller;
    turn.current += 1;
    access.onStart();
    // An earlier save may already be uncertain, in this form or one that has gone.
    const hadUncertain = saveState === 'unconfirmed' || hasUncertain(cache, accountId);
    const sent = toInput(values);
    activeSent.current = sent;
    // The marker is set before the request leaves, so leaving or replacing the form while it is
    // running is covered. Only a definite answer may take it away again.
    rememberUncertain(cache, accountId);
    const endWrite = beginSharedWrite(cache, accountId);
    setSaveState('saving');
    let unknownOutcome = false;
    try {
      // Stopping this before it is sent still stops it. After that, leaving only stops the wait.
      await untilStopped(
        scope.forWrite(() => controller.signal.throwIfAborted()).experts.saveMyDetails.mutate(sent),
        controller.signal,
        access,
      );
      if (controller.signal.aborted) return;
      // `values` is what this save sent, even if the fields have changed since.
      // Known limit: an older lost save that is still running can finish after this one.
      unresolved.current = [];
      blind.current = false;
      forgetUncertain(cache, accountId);
      setBaseline(values);
      setFailedSave(false);
      setSaveState('idle');
      setDone(true);
      // The save is over. Refresh in the background, so it neither keeps this form busy nor
      // reports to a form that has gone, or one that has since been saved again.
      active.current = null;
      activeSent.current = null;
      // Always refresh after a save worked. Tell the page only if the form is still there.
      void cache.invalidateQueries({ queryKey: detailsKey }).then(() => {
        if (alive.current) onSaved?.();
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const failure = describeProblem(error);
      // Decide first whether the reply is a definite refusal. Only one on this action's list
      // proves the save did not commit. Anything else may have reached the server, even when
      // its status says access was lost.
      const definite = isDefiniteRefusal(error, SAVE_REFUSALS);
      if (definite && !hadUncertain) forgetUncertain(cache, accountId);
      if (isLostAccess(error)) {
        // This reply has been handled, so the clean-up below must not call it uncertain again.
        active.current = null;
        activeSent.current = null;
        // Every private value goes. The yes/no marker stays unless the refusal was definite and
        // nothing earlier was uncertain, so Submit stays blocked before and after Retry.
        if (definite && failure.reason === 'account_blocked') {
          // A blocked account may still read its own details, but an inactive one may not. Only
          // a new read can tell, and it runs even if this form has gone.
          access.checkFirst(
            () => scope.rpc.experts.myDetails.query(),
            serverMessages['account_blocked'] ?? failure.message,
          );
        } else access.close();
        return;
      }
      setProblem(serverMessages[failure.reason ?? ''] ?? failure.message);
      // Even if it was changed back meanwhile, a failed save leaves the fields unsaved.
      setFailedSave(true);
      // An earlier lost reply stays unknown after a later refusal, until a read confirms it or a
      // save works.
      unknownOutcome = !definite || hadUncertain;
      // A refusal does not settle an earlier lost save, so both stay unresolved.
      if (unknownOutcome) unresolved.current.push(sent);
      setSaveState(unknownOutcome ? 'unconfirmed' : 'idle');
    } finally {
      endWrite();
      if (active.current === controller) {
        active.current = null;
        activeSent.current = null;
      }
    }
    // Not awaited: a slow read must never keep the Save button busy.
    if (unknownOutcome) void check();
  }

  const preview = ratePreview(values.rateAmount, values.rateCurrency);
  const form = (
    <Form onSubmit={submit} aria-label="Personal details" className="min-w-0 max-w-xl">
      <DetailsNotice />
      <Field label="Legal name" required error={errors.legalName}>
        <Input
          value={values.legalName}
          onChange={(event) => set('legalName')(event.target.value)}
          autoComplete="name"
        />
      </Field>
      <Field label="Phone number" required error={errors.phone}>
        <Input
          type="tel"
          value={values.phone}
          onChange={(event) => set('phone')(event.target.value)}
          autoComplete="tel"
        />
      </Field>
      <Field
        label="Country code"
        hint="Two letters, for example GB or US."
        required
        error={errors.countryCode}
      >
        <Input
          value={values.countryCode}
          maxLength={2}
          onChange={(event) => set('countryCode')(event.target.value.toUpperCase())}
          autoComplete="country"
        />
      </Field>
      <Field label="Time zone" required error={errors.timezone}>
        <Select
          value={values.timezone}
          placeholder="Choose a time zone"
          options={zoneNames.map((zone) => ({ value: zone, label: zone }))}
          onChange={(event) => set('timezone')(event.target.value)}
        />
      </Field>
      <Field label="LinkedIn profile" optional error={errors.linkedinUrl}>
        <Input
          type="url"
          value={values.linkedinUrl}
          onChange={(event) => set('linkedinUrl')(event.target.value)}
        />
      </Field>
      <Field label="Hours available each week" required error={errors.weeklyHours}>
        <Input
          inputMode="numeric"
          value={values.weeklyHours}
          onChange={(event) => set('weeklyHours')(event.target.value)}
        />
      </Field>
      <fieldset className="flex min-w-0 flex-col gap-stack">
        <legend className="text-sm font-medium">
          Expected hourly rate <span className="font-normal text-ink-muted">(optional)</span>
        </legend>
        <Field
          label="Currency code"
          hint="Three letters, for example GBP."
          error={errors.rateCurrency}
        >
          <Input
            value={values.rateCurrency}
            maxLength={3}
            onChange={(event) => set('rateCurrency')(event.target.value.toUpperCase())}
          />
        </Field>
        <Field
          label="Hourly rate in minor units"
          hint="Whole minor units, such as pence or cents. 9500 GBP is £95 per hour."
          error={errors.rateAmount}
        >
          <Input
            inputMode="numeric"
            value={values.rateAmount}
            onChange={(event) => set('rateAmount')(event.target.value)}
          />
        </Field>
        {preview !== null && <p role="status">This reads as {preview}.</p>}
      </fieldset>
      {problem && (
        <p role="alert" className="font-medium text-danger">
          {problem}
        </p>
      )}
      {saveState === 'unconfirmed' && (
        <div role="alert">
          <p>We could not confirm that your details were saved. Save them again to be sure.</p>
        </div>
      )}
      {done && (
        <p role="status">
          {dirty
            ? 'Your earlier details are saved, but your newer changes are not saved yet.'
            : 'Your details are saved.'}
        </p>
      )}
      <Button type="submit" loadingLabel="Saving…">
        Save details
      </Button>
    </Form>
  );
  // A disabled fieldset disables every field and button inside it.
  return (
    <>
      {/* A page that sets `locked` explains why itself. */}
      {submitting && locked !== true && (
        <p role="status">
          Your details cannot be changed while a Submit is waiting for its answer. Open that
          application and check it. If its status does not change, contact the team at
          experts@aptura.example (demo placeholder; not monitored).
        </p>
      )}
      <fieldset disabled={lockedNow} className="contents">
        {form}
      </fieldset>
    </>
  );
}
