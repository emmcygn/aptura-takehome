import { Button, Checkbox, Dialog, Field, Input, Select, useToast } from '@aptura/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ColumnId, PipelineCardData } from './project-pipeline.types';

const LABELS: Record<ColumnId, string> = {
  matched: 'Matched',
  invited: 'Invited',
  test: 'Test',
  identity: 'ID check',
  bank: 'Bank',
  terms: 'Terms',
  ready: 'Ready',
  staffed: 'Staffed',
  out: 'Out',
};

export function ScheduleCallDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  cards,
  initialExpertIds,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  cards: readonly PipelineCardData[];
  initialExpertIds: readonly string[];
}) {
  const { rpc } = usePrivateApi();
  const cache = useQueryClient();
  const toast = useToast();
  const [kind, setKind] = useState<'group' | 'one_to_one'>('group');
  const [title, setTitle] = useState(`${projectName} – group kickoff`);
  const [starts, setStarts] = useState('');
  const [duration, setDuration] = useState('30');
  const [joinUrl, setJoinUrl] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set(initialExpertIds));
  useEffect(() => {
    if (open) {
      setSelected(new Set(initialExpertIds));
      if (initialExpertIds.length === 1) {
        const person = cards.find(({ expertId }) => expertId === initialExpertIds[0]);
        setKind('one_to_one');
        setTitle(`Scoping call with ${person?.name ?? 'expert'}`);
      }
    }
  }, [open, initialExpertIds, cards]);
  const mutation = useMutation({
    mutationFn: () =>
      rpc.projects.scheduleCall.mutate({
        projectId,
        kind,
        title: title.trim(),
        startsAt: new Date(starts).toISOString(),
        durationMinutes: Number(duration),
        joinUrl: joinUrl.trim() === '' ? null : joinUrl.trim(),
        expertIds: [...selected],
      }),
    onSuccess: (result) => {
      toast({
        title: `Invites sent to ${result.sent.length}`,
        description:
          result.skipped.length === 0
            ? undefined
            : `${result.skipped.length} skipped: ${result.skipped[0]?.reason ?? 'email unavailable'}`,
      });
      onOpenChange(false);
      void cache.invalidateQueries({ queryKey: ['project-pipeline', projectId] });
    },
    onError: (error) => toast({ tone: 'danger', title: describeProblem(error).message }),
  });
  const columns = [
    ...new Set(cards.filter(({ column }) => column !== 'out').map(({ column }) => column)),
  ];
  const toggleColumn = (column: PipelineCardData['column']) => {
    const ids = cards.filter((card) => card.column === column).map(({ expertId }) => expertId);
    setSelected((current) => {
      const next = new Set(current);
      const add = ids.some((id) => !next.has(id));
      for (const id of ids) {
        if (add) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Schedule call">
      <div className="flex flex-col gap-4">
        <Field label="Call type">
          <Select
            value={kind}
            options={[
              { value: 'group', label: 'Group' },
              { value: 'one_to_one', label: '1:1' },
            ]}
            onChange={(event) => setKind(event.target.value as 'group' | 'one_to_one')}
          />
        </Field>
        <Field label="Title">
          <Input value={title} onChange={(event) => setTitle(event.target.value)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={`Date and time (${Intl.DateTimeFormat().resolvedOptions().timeZone})`}>
            <Input
              type="datetime-local"
              value={starts}
              onChange={(event) => setStarts(event.target.value)}
            />
          </Field>
          <Field label="Duration">
            <Select
              value={duration}
              options={[15, 30, 45, 60].map((n) => ({ value: String(n), label: `${n} minutes` }))}
              onChange={(event) => setDuration(event.target.value)}
            />
          </Field>
        </div>
        <Field label="Join link" hint="Leave blank to show “Link to follow”." optional>
          <Input type="url" value={joinUrl} onChange={(event) => setJoinUrl(event.target.value)} />
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="font-medium">Invitees</legend>
          <div className="flex flex-wrap gap-2">
            {columns.map((column) => (
              <Button key={column} onClick={() => toggleColumn(column)}>
                {LABELS[column]}
              </Button>
            ))}
          </div>
          {cards
            .filter(({ column }) => column !== 'out')
            .map((card) => (
              <Checkbox
                key={card.expertId}
                label={`${card.name} · ${LABELS[card.column]}`}
                checked={selected.has(card.expertId)}
                onChange={(event) =>
                  setSelected((current) => {
                    const next = new Set(current);
                    if (event.target.checked) next.add(card.expertId);
                    else next.delete(card.expertId);
                    return next;
                  })
                }
              />
            ))}
        </fieldset>
        <Button
          variant="primary"
          disabled={
            selected.size === 0 ||
            starts === '' ||
            title.trim() === '' ||
            (kind === 'one_to_one' && selected.size !== 1)
          }
          onClick={() => mutation.mutate()}
        >
          Send invites
        </Button>
      </div>
    </Dialog>
  );
}
