import { Badge, Button, Card, Checkbox, Field, Input, Select, Textarea } from '@aptura/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { RoleSummary, type RoleFields } from './role-summary';

type Person = { expertId: string; name: string; note: string };

const RESULT_TEXT: Record<string, string> = {
  sent: 'Invited',
  already_sent: 'Already sent',
  already_invited: 'Already has an open invite',
  not_eligible: 'Cannot be invited right now',
};

export type PayDraft = {
  rate: string;
  currency: string;
  unit: 'hour' | 'day' | 'task' | 'case' | 'fixed';
};

/**
 * When no job on the project lists pay. The rate stays empty, so ops must type
 * one: a made-up default ended up on invites that didn't match the job (swarm M5).
 */
export const defaultPay: PayDraft = { rate: '', currency: 'GBP', unit: 'hour' };

/** Whole minor units from what ops typed. Null when it is not a usable amount. */
export function payOf(draft: PayDraft) {
  const major = Number(draft.rate);
  if (!Number.isFinite(major) || major < 0 || draft.rate.trim() === '') return null;
  return {
    rateMinor: Math.round(major * 100),
    currency: draft.currency,
    rateUnit: draft.unit,
    hoursPerWeek: null,
    startsOn: null,
  };
}

export type JobRate = {
  rateMinMinor: number | null;
  rateMaxMinor: number | null;
  rateCurrency: string | null;
  rateUnit: string | null;
};

/**
 * The pay a project's jobs advertise, as a draft ops can change. The first job with pay wins and
 * the amount starts at its advertised minimum, as offers do. Null when no job lists pay.
 */
export function payFromJobs(jobs: readonly JobRate[]): PayDraft | null {
  for (const job of jobs) {
    const minor = job.rateMinMinor ?? job.rateMaxMinor;
    if (minor === null || job.rateCurrency === null || job.rateUnit === null) continue;
    const unit = UNIT_OPTIONS.find(({ value }) => value === job.rateUnit)?.value;
    if (unit === undefined) continue;
    return { rate: String(minor / 100), currency: job.rateCurrency, unit };
  }
  return null;
}

const UNIT_OPTIONS: { value: PayDraft['unit']; label: string }[] = [
  { value: 'hour', label: 'Hour' },
  { value: 'day', label: 'Day' },
  { value: 'task', label: 'Task' },
  { value: 'case', label: 'Case' },
  { value: 'fixed', label: 'Fixed' },
];

/** Blue when a field still holds the project's value, amber once ops has changed it. */
function SourceHint({ from, same }: { from: string; same: boolean }) {
  return same ? (
    <Badge tone="info">From the project</Badge>
  ) : (
    <Badge tone="warning">Changed (project: {from})</Badge>
  );
}

export function PayFields({
  pay,
  onChange,
  from = null,
}: {
  pay: PayDraft;
  onChange: (next: PayDraft) => void;
  /** The project's own pay. When given, each field says whether it still matches. */
  from?: PayDraft | null;
}) {
  const currencies = [...new Set(['GBP', 'USD', 'EUR', pay.currency])];
  const unitLabel = (unit: string) =>
    UNIT_OPTIONS.find(({ value }) => value === unit)?.label ?? unit;
  const sameRate =
    from !== null && Number(pay.rate) === Number(from.rate) && pay.rate.trim() !== '';
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <Field
        label="Rate"
        hint={from === null ? undefined : <SourceHint from={from.rate} same={sameRate} />}
      >
        <Input
          inputMode="decimal"
          value={pay.rate}
          onChange={(e) => onChange({ ...pay, rate: e.target.value })}
        />
      </Field>
      <Field
        label="Currency"
        hint={
          from === null ? undefined : (
            <SourceHint from={from.currency} same={pay.currency === from.currency} />
          )
        }
      >
        <Select
          value={pay.currency}
          options={currencies.map((value) => ({ value, label: value }))}
          onChange={(e) => onChange({ ...pay, currency: e.target.value })}
        />
      </Field>
      <Field
        label="Per"
        hint={
          from === null ? undefined : (
            <SourceHint from={unitLabel(from.unit)} same={pay.unit === from.unit} />
          )
        }
      >
        <Select
          value={pay.unit}
          options={UNIT_OPTIONS}
          onChange={(e) => onChange({ ...pay, unit: e.target.value as PayDraft['unit'] })}
        />
      </Field>
    </div>
  );
}

/** Pick people from the project's ranked list or a pool search, then send the invites. */
export function InvitePanel({
  projectId,
  skills,
  role,
  jobs,
}: {
  projectId: string;
  skills: readonly string[];
  /** What the invite email says about the work. Pay comes from the fields below. */
  role?: Omit<RoleFields, 'pay'>;
  /** The project's jobs. The invite starts from the pay they advertise. */
  jobs: readonly JobRate[];
}) {
  const { rpc, query } = usePrivateApi();
  const cache = useQueryClient();
  const [mode, setMode] = useState<'ranked' | 'pool'>('ranked');
  const [skill, setSkill] = useState(skills[0] ?? '');
  const [picked, setPicked] = useState<Map<string, Person>>(new Map());
  const [draft, setPay] = useState<PayDraft | null>(null);
  const projectPay = payFromJobs(jobs);
  const pay = draft ?? projectPay ?? defaultPay;
  const [message, setMessage] = useState('');
  // One key per click on Send. A retry after a network error reuses it, so nothing sends twice.
  const key = useRef(crypto.randomUUID());

  const ranked = useQuery({
    ...query(['projects', 'ranked', projectId], (api, signal) =>
      api.matching.list.query(
        { projectId, group: 'ranked', includePipeline: true, limit: 20 },
        { signal },
      ),
    ),
    enabled: mode === 'ranked',
  });
  // A search sends a POST, so it runs on a button, never by itself when a filter changes.
  const pool = useMutation({
    mutationFn: () =>
      watchAccess(
        cache,
        rpc.search.run.mutate({
          skills: { terms: skill === '' ? [] : [skill], match: 'any' },
          domains: { terms: [], match: 'any' },
          score: null,
          projects: { ids: [], match: 'any' },
          includeBlocked: false,
          limit: 20,
        }),
      ),
  });

  const people: Person[] =
    mode === 'ranked'
      ? (ranked.data?.rows ?? []).map((row) => ({
          expertId: row.expertId,
          name: row.name,
          note: `Score ${row.score}`,
        }))
      : (pool.data?.rows ?? []).map((row) => ({
          expertId: row.expertId,
          name: row.name,
          note: row.reasons.map((reason) => reason.label).join(', '),
        }));
  const loading = mode === 'ranked' ? ranked.isPending : pool.isPending;
  const failed = mode === 'ranked' ? ranked.error : pool.error;
  const searched = mode === 'ranked' || pool.data !== undefined;

  const toggle = (person: Person, on: boolean) =>
    setPicked((current) => {
      const next = new Map(current);
      if (on) next.set(person.expertId, person);
      else next.delete(person.expertId);
      return next;
    });

  const send = useMutation({
    mutationFn: async () => {
      const amount = payOf(pay);
      if (amount === null) throw new Error('Enter the rate as a number.');
      return watchAccess(
        cache,
        rpc.projects.invite.mutate({
          projectId,
          expertIds: [...picked.keys()],
          pay: amount,
          message: message.trim() === '' ? null : message.trim(),
          idempotencyKey: key.current,
        }),
      );
    },
    onSuccess: () => {
      key.current = crypto.randomUUID();
      setPicked(new Map());
      void cache.invalidateQueries({ queryKey: ['projects', 'invitations', projectId] });
    },
  });
  // The chosen people clear once sent, so keep their names for the result lines.
  const [sentNames, setSentNames] = useState<Map<string, string>>(new Map());

  return (
    <Card>
      <h2 className="font-heading text-xl">Invite experts</h2>
      <div className="mt-4 flex flex-col gap-4">
        <div className="flex flex-wrap items-end gap-2">
          <Button
            variant={mode === 'ranked' ? 'primary' : 'secondary'}
            aria-pressed={mode === 'ranked'}
            onClick={() => setMode('ranked')}
          >
            Ranked for this project
          </Button>
          <Button
            variant={mode === 'pool' ? 'primary' : 'secondary'}
            aria-pressed={mode === 'pool'}
            onClick={() => setMode('pool')}
          >
            Search the pool
          </Button>
          {mode === 'pool' && (
            <>
              <div className="w-56">
                <Field label="Skill">
                  <Select
                    value={skill}
                    placeholder="Any skill"
                    options={skills.map((value) => ({ value, label: value }))}
                    onChange={(e) => setSkill(e.target.value)}
                  />
                </Field>
              </div>
              <Button onClick={() => pool.mutate()}>Search</Button>
            </>
          )}
        </div>
        {!searched && !pool.isPending && !pool.isError ? (
          <p className="text-ink-muted">Pick a skill and press Search.</p>
        ) : loading ? (
          <p role="status">Loading experts…</p>
        ) : failed ? (
          <p role="alert">{describeProblem(failed).message}</p>
        ) : people.length === 0 ? (
          <p className="text-ink-muted">Nobody matches yet.</p>
        ) : (
          <ul className="flex list-none flex-col gap-2 p-0" aria-label="Experts to invite">
            {people.map((person) => (
              <li key={person.expertId} className="flex flex-wrap items-center gap-3">
                <Checkbox
                  label={person.name}
                  checked={picked.has(person.expertId)}
                  onCheckedChange={(on) => toggle(person, on)}
                />
                <span className="text-ink-muted">{person.note}</span>
              </li>
            ))}
          </ul>
        )}
        <PayFields pay={pay} onChange={setPay} from={projectPay} />
        {role !== undefined && (
          <RoleSummary
            role={{ ...role, pay: payOf(pay) }}
            note="What the invite email tells them about the work. Lines with nothing to show are left out; edit the project to fill them in."
          />
        )}
        <Field label="Message" hint="Shown in the email. Optional." optional>
          <Textarea
            rows={2}
            maxLength={500}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </Field>
        {send.isError && (
          <p role="alert" className="font-medium text-danger">
            {send.error instanceof Error && !('data' in send.error)
              ? send.error.message
              : describeProblem(send.error).message}
          </p>
        )}
        {send.data && (
          <ul role="status" className="list-none p-0">
            {send.data.outcomes.map((outcome) => (
              <li key={outcome.expertId}>
                {sentNames.get(outcome.expertId) ?? 'Expert'}:{' '}
                {RESULT_TEXT[outcome.result] ?? outcome.result}
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center gap-3">
          <Button
            variant="primary"
            disabled={picked.size === 0}
            loading={send.isPending}
            loadingLabel="Sending…"
            onClick={() => {
              setSentNames(new Map([...picked].map(([id, person]) => [id, person.name])));
              send.mutate();
            }}
          >
            {`Send ${picked.size === 0 ? '' : picked.size + ' '}invite${picked.size === 1 ? '' : 's'}`}
          </Button>
          {picked.size > 0 && <Badge tone="info">{picked.size} chosen</Badge>}
        </div>
      </div>
    </Card>
  );
}
