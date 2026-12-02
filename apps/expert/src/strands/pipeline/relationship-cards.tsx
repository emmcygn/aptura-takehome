import { Button, Checkbox, Field, Form, Input, RadioGroup, Select } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { usePrivateApi } from '../../router';
import { problemText } from './application-text';

/*
 * Experts stay with us between projects. These two cards hold what they tell us in between:
 * when they can work (ranking and Bring back use it) and how we may contact them (every
 * optional email checks it). Both sit on the profile page.
 */

export const availabilityKey = ['pipeline', 'availability'] as const;
export const contactPreferencesKey = ['pipeline', 'contact-preferences'] as const;

type AvailabilityValues = {
  weeklyHours: string;
  timezone: string;
  availableFrom: string;
  availableUntil: string;
  unavailable: boolean;
  returnsOn: string;
};

function zoneOptions(saved: string) {
  const names = Intl.supportedValuesOf('timeZone');
  const all = [...new Set(['UTC', ...(saved === '' ? [] : [saved]), ...names])];
  return all.map((zone) => ({ value: zone, label: zone }));
}

const blankToNull = (value: string) => (value.trim() === '' ? null : value.trim());

/** Hours, time zone, dates, and "not available right now". */
export function AvailabilityCard() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const saved = useQuery(
    scope.query(availabilityKey, (rpc, signal) =>
      rpc.experts.myAvailability.query(undefined, { signal }),
    ),
  );
  const [values, setValues] = useState<AvailabilityValues | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (saved.data === undefined || saved.data === null || values !== null) return;
    setValues({
      weeklyHours: saved.data.weeklyHours === null ? '' : String(saved.data.weeklyHours),
      timezone: saved.data.timezone ?? '',
      availableFrom: saved.data.availableFrom ?? '',
      availableUntil: saved.data.availableUntil ?? '',
      unavailable: saved.data.unavailable,
      returnsOn: saved.data.returnsOn ?? '',
    });
  }, [saved.data, values]);

  if (saved.isPending) return <p role="status">Loading your availability…</p>;
  if (saved.isError || values === null) {
    return <p role="alert">Could not load your availability. Reload the page to try again.</p>;
  }
  const set = (patch: Partial<AvailabilityValues>) => {
    setDone(null);
    setValues({ ...values, ...patch });
  };

  async function save() {
    if (values === null) return;
    setProblem(null);
    const hours = values.weeklyHours.trim();
    if (hours !== '' && (!/^\d{1,3}$/.test(hours) || Number(hours) > 168)) {
      setProblem('Enter a whole number of hours from 0 to 168, or leave it blank.');
      return;
    }
    if (
      values.availableFrom !== '' &&
      values.availableUntil !== '' &&
      values.availableUntil < values.availableFrom
    ) {
      setProblem('“Available until” must be on or after “Available from”.');
      return;
    }
    try {
      const next = await scope
        .forWrite(() => {})
        .experts.saveMyAvailability.mutate({
          weeklyHours: hours === '' ? null : Number(hours),
          timezone: blankToNull(values.timezone),
          availableFrom: blankToNull(values.availableFrom),
          availableUntil: blankToNull(values.availableUntil),
          unavailable: values.unavailable,
          returnsOn: values.unavailable ? blankToNull(values.returnsOn) : null,
        });
      cache.setQueryData(availabilityKey, next);
      setDone('Availability saved.');
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  return (
    <Form onSubmit={save} className="flex flex-col gap-4" aria-label="Availability">
      <p className="text-ink-muted">
        We only suggest you for projects when you’re free. Update this whenever it changes.
      </p>
      <Checkbox
        label="Not available right now"
        hint="We won’t suggest you for new projects or bring you back until you return."
        checked={values.unavailable}
        onCheckedChange={(checked) => set({ unavailable: checked })}
      />
      {values.unavailable && (
        <Field label="Back on" optional>
          <Input
            type="date"
            value={values.returnsOn}
            onChange={(event) => set({ returnsOn: event.target.value })}
          />
        </Field>
      )}
      <Field label="Hours per week" optional>
        <Input
          inputMode="numeric"
          value={values.weeklyHours}
          onChange={(event) => set({ weeklyHours: event.target.value })}
        />
      </Field>
      <Field label="Time zone" optional>
        <Select
          placeholder="Choose a time zone"
          options={zoneOptions(values.timezone)}
          value={values.timezone}
          onChange={(event) => set({ timezone: event.target.value })}
        />
      </Field>
      <div className="flex flex-col gap-4 sm:flex-row">
        <Field label="Available from" optional className="flex-1">
          <Input
            type="date"
            value={values.availableFrom}
            onChange={(event) => set({ availableFrom: event.target.value })}
          />
        </Field>
        <Field label="Available until" optional className="flex-1">
          <Input
            type="date"
            value={values.availableUntil}
            onChange={(event) => set({ availableUntil: event.target.value })}
          />
        </Field>
      </div>
      {problem !== null && (
        <p role="alert" className="font-medium text-danger">
          {problem}
        </p>
      )}
      {done !== null && <p role="status">{done}</p>}
      <Button type="submit" className="self-start" loadingLabel="Saving…">
        Save availability
      </Button>
    </Form>
  );
}

type Channel = 'email' | 'sms' | 'whatsapp' | 'slack';
type Frequency = 'any' | 'weekly_digest' | 'matching_only';
type Topic = 'new_projects' | 'bring_back' | 'reminders';
type Preferences = { channels: Channel[]; frequency: Frequency; topics: Topic[] };

const SOON: { value: Channel; label: string }[] = [
  { value: 'sms', label: 'Text message' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'slack', label: 'Slack' },
];
const TOPICS: { value: Topic; label: string }[] = [
  { value: 'new_projects', label: 'New projects' },
  { value: 'bring_back', label: 'Coming back to work like your past projects' },
  { value: 'reminders', label: 'Reminders to finish a step' },
];

/** Channels, how often, and what about. Offers and payments are always sent. */
export function ContactPreferencesCard() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const saved = useQuery(
    scope.query(contactPreferencesKey, (rpc, signal) =>
      rpc.experts.myContactPreferences.query(undefined, { signal }),
    ),
  );
  const [values, setValues] = useState<Preferences | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (saved.data !== undefined && values === null) setValues(saved.data as Preferences);
  }, [saved.data, values]);

  if (saved.isPending) return <p role="status">Loading your contact preferences…</p>;
  if (saved.isError || values === null) {
    return (
      <p role="alert">Could not load your contact preferences. Reload the page to try again.</p>
    );
  }
  const set = (patch: Partial<Preferences>) => {
    setDone(null);
    setValues({ ...values, ...patch });
  };
  const toggle = <T,>(list: T[], item: T, on: boolean) =>
    on ? [...new Set([...list, item])] : list.filter((value) => value !== item);

  async function save() {
    if (values === null) return;
    setProblem(null);
    try {
      const next = await scope.forWrite(() => {}).experts.saveMyContactPreferences.mutate(values);
      cache.setQueryData(contactPreferencesKey, next);
      setDone('Contact preferences saved.');
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  return (
    <Form onSubmit={save} className="flex flex-col gap-4" aria-label="Contact preferences">
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">How we contact you</legend>
        <Checkbox
          label="Email"
          checked={values.channels.includes('email')}
          onCheckedChange={(on) => set({ channels: toggle(values.channels, 'email', on) })}
        />
        {SOON.map((channel) => (
          <Checkbox
            key={channel.value}
            label={`${channel.label} (coming soon)`}
            checked={false}
            disabled
          />
        ))}
      </fieldset>
      <RadioGroup<Frequency>
        label="How often"
        value={values.frequency}
        onValueChange={(frequency) => set({ frequency })}
        options={[
          { value: 'any', label: 'Whenever there’s something for me' },
          { value: 'weekly_digest', label: 'At most once a week' },
          { value: 'matching_only', label: 'Only for projects that match my skills' },
        ]}
      />
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">What about</legend>
        {TOPICS.map((topic) => (
          <Checkbox
            key={topic.value}
            label={topic.label}
            checked={values.topics.includes(topic.value)}
            onCheckedChange={(on) => set({ topics: toggle(values.topics, topic.value, on) })}
          />
        ))}
      </fieldset>
      <p className="text-ink-muted">
        Offers, contracts and payments are always sent. An unsubscribe link in any email still stops
        all optional email, whatever you choose here.
      </p>
      {problem !== null && (
        <p role="alert" className="font-medium text-danger">
          {problem}
        </p>
      )}
      {done !== null && <p role="status">{done}</p>}
      <Button type="submit" className="self-start" loadingLabel="Saving…">
        Save contact preferences
      </Button>
    </Form>
  );
}
