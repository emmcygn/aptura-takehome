import {
  Badge,
  Button,
  Card,
  Checkbox,
  DataTable,
  Field,
  Input,
  Select,
  formatDate,
  type BadgeTone,
} from '@aptura/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { defaultPay, PayFields, payOf } from './invite-panel';

const TIERS: Record<string, { label: string; tone: BadgeTone }> = {
  restaff_priority: { label: 'Re-staff priority', tone: 'success' },
  eligible: { label: 'Eligible', tone: 'info' },
  provisional: { label: 'Provisional', tone: 'neutral' },
  needs_review: { label: 'Needs review', tone: 'warning' },
};

const RESULT_TEXT: Record<string, string> = {
  sent: 'Email sent',
  already_sent: 'Already sent',
  already_invited: 'Already has an open invite',
  not_eligible: 'Not on the list now',
};

/** Experts who did well before and have been away. One action sends the reactivation email. */
export default function Page() {
  const { rpc, query } = usePrivateApi();
  const cache = useQueryClient();
  const [projectId, setProjectId] = useState('');
  const [days, setDays] = useState('30');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pay, setPay] = useState(defaultPay);
  const key = useRef(crypto.randomUUID());
  const inactiveDays = Math.max(1, Math.min(3650, Math.floor(Number(days)) || 30));

  const projects = useQuery(
    query(['projects', 'opsList'], (api, signal) =>
      api.projects.opsList.query(undefined, { signal }),
    ),
  );
  const active = (projects.data?.projects ?? []).filter((project) => project.status === 'active');
  const dormant = useQuery(
    query(['projects', 'dormant', projectId, inactiveDays], (api, signal) =>
      api.projects.dormant.query(
        { inactiveDays, ...(projectId === '' ? {} : { projectId }) },
        { signal },
      ),
    ),
  );
  const report = useQuery(
    query(['projects', 'reactivation-report', projectId], (api, signal) =>
      api.projects.reactivationReport.query(projectId === '' ? {} : { projectId }, { signal }),
    ),
  );
  const experts = dormant.data?.experts ?? [];
  const names = new Map(experts.map((expert) => [expert.expertId, expert.name]));

  const send = useMutation({
    mutationFn: async () => {
      const amount = payOf(pay);
      if (amount === null) throw new Error('Enter the rate as a number.');
      return rpc.projects.reactivate.mutate({
        projectId,
        expertIds: [...picked],
        pay: amount,
        inactiveDays,
        idempotencyKey: key.current,
      });
    },
    onSuccess: () => {
      key.current = crypto.randomUUID();
      setPicked(new Set());
      void cache.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <p className="text-ink-muted">
        People who finished work with us, have not been on a project for a while, and were not
        removed. Choose a project to see who matches it.
      </p>
      <Card>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Bring them back to">
            <Select
              value={projectId}
              placeholder="Choose an active project"
              options={active.map((project) => ({ value: project.id, label: project.name }))}
              onChange={(e) => {
                setProjectId(e.target.value);
                setPicked(new Set());
              }}
            />
          </Field>
          <Field label="Away for at least (days)">
            <Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
        </div>
      </Card>
      <DataTable
        label="Past experts"
        rows={experts}
        status={dormant.isError ? 'error' : dormant.isPending ? 'loading' : 'ready'}
        error={{
          message: describeProblem(dormant.error).message,
          onRetry: () => dormant.refetch(),
        }}
        empty={{ title: 'Nobody has been away that long.' }}
        getRowId={(row) => row.expertId}
        getRowLabel={(row) => row.name}
        columns={[
          {
            id: 'pick',
            header: 'Choose',
            cell: (row) => (
              <Checkbox
                label={`Choose ${row.name}`}
                disabled={projectId === '' || row.pendingInvite}
                checked={picked.has(row.expertId)}
                onCheckedChange={(on) =>
                  setPicked((current) => {
                    const next = new Set(current);
                    if (on) next.add(row.expertId);
                    else next.delete(row.expertId);
                    return next;
                  })
                }
              />
            ),
          },
          { id: 'name', header: 'Expert', cell: (row) => row.name },
          {
            id: 'tier',
            header: 'Quality',
            cell: (row) =>
              row.tier === null ? (
                'Not rated'
              ) : (
                <Badge tone={TIERS[row.tier]?.tone ?? 'neutral'}>
                  {TIERS[row.tier]?.label ?? row.tier}
                </Badge>
              ),
          },
          { id: 'last', header: 'Last project', cell: (row) => row.lastProjectName ?? 'None' },
          {
            id: 'away',
            header: 'Last active',
            cell: (row) => formatDate(row.lastActiveAt, { timeZone: 'UTC' }),
          },
          {
            id: 'quiz',
            header: 'Best quiz',
            align: 'right',
            cell: (row) => (row.bestQuizScore === null ? 'None' : Math.round(row.bestQuizScore)),
          },
          {
            id: 'match',
            header: 'Matches project',
            align: 'right',
            cell: (row) =>
              row.matchCount === null ? '' : row.pendingInvite ? 'Invited' : row.matchCount,
          },
        ]}
      />
      <Card>
        <h2 className="font-heading text-xl">Send the email</h2>
        <div className="mt-4 flex flex-col gap-4">
          <PayFields pay={pay} onChange={setPay} />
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
                  {names.get(outcome.expertId) ?? 'Expert'}:{' '}
                  {RESULT_TEXT[outcome.result] ?? outcome.result}
                </li>
              ))}
            </ul>
          )}
          <div>
            <Button
              variant="primary"
              disabled={projectId === '' || picked.size === 0}
              loading={send.isPending}
              loadingLabel="Sending…"
              onClick={() => send.mutate()}
            >
              {`Send bring-back email${picked.size > 1 ? `s (${picked.size})` : ''}`}
            </Button>
          </div>
        </div>
      </Card>
      <Card>
        <h2 className="font-heading text-xl">What happened</h2>
        <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
          {[
            ['Sent', report.data?.sent],
            ['Opened the link', report.data?.opened],
            ['Accepted', report.data?.accepted],
            ['Applied again', report.data?.reApplied],
          ].map(([label, value]) => (
            <div key={String(label)}>
              <dt className="text-[0.8125rem] text-ink-muted">{label}</dt>
              <dd className="text-2xl font-semibold tabular-nums">{value ?? '–'}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}
