import { Button, Dialog, Field, Input, Textarea, useToast } from '@aptura/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';

type JobPay = {
  rateMinMinor: number | null;
  rateMaxMinor: number | null;
  rateCurrency: string | null;
  rateUnit: string | null;
  expectedUnits: number | null;
};

export function InviteSelectedDialog({
  open,
  onOpenChange,
  projectId,
  targetPassRatePct,
  job,
  expertIds,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  targetPassRatePct: number | null;
  job: JobPay | null;
  expertIds: readonly string[];
}) {
  const { rpc } = usePrivateApi();
  const cache = useQueryClient();
  const toast = useToast();
  const [rate, setRate] = useState(String((job?.rateMaxMinor ?? job?.rateMinMinor ?? 0) / 100));
  const [message, setMessage] = useState(
    targetPassRatePct === null
      ? ''
      : `About ${targetPassRatePct} in 100 people pass this project's test.`,
  );
  const key = useRef(crypto.randomUUID());
  const send = useMutation({
    mutationFn: () =>
      rpc.projects.invite.mutate({
        projectId,
        expertIds: [...expertIds],
        pay: {
          rateMinor: Math.round(Number(rate) * 100),
          currency: job?.rateCurrency ?? 'GBP',
          rateUnit: (job?.rateUnit as 'hour' | 'day' | 'task' | 'case' | 'fixed') ?? 'hour',
          hoursPerWeek:
            job?.expectedUnits == null || job.expectedUnits > 168 ? null : job.expectedUnits,
          startsOn: null,
        },
        message: message.trim() === '' ? null : message.trim(),
        idempotencyKey: key.current,
      }),
    onSuccess: (result) => {
      const sent = result.outcomes.filter(({ result }) => result === 'sent').length;
      toast({ title: `${sent} ${sent === 1 ? 'invite' : 'invites'} sent` });
      key.current = crypto.randomUUID();
      onOpenChange(false);
      void cache.invalidateQueries({ queryKey: ['project-pipeline', projectId] });
      void cache.invalidateQueries({ queryKey: ['project-matches', projectId] });
    },
    onError: (error) => toast({ tone: 'danger', title: describeProblem(error).message }),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={`Invite selected (${expertIds.length})`}>
      <div className="flex flex-col gap-4">
        <Field label={`Rate (${job?.rateCurrency ?? 'GBP'} per ${job?.rateUnit ?? 'hour'})`}>
          <Input
            inputMode="decimal"
            value={rate}
            onChange={(event) => setRate(event.target.value)}
          />
        </Field>
        <Field label="Message" optional>
          <Textarea rows={4} value={message} onChange={(event) => setMessage(event.target.value)} />
        </Field>
        <Button
          variant="primary"
          disabled={expertIds.length === 0 || !Number.isFinite(Number(rate))}
          onClick={() => send.mutate()}
        >
          Send
        </Button>
      </div>
    </Dialog>
  );
}
