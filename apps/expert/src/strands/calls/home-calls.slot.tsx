import { Button, ButtonLink, Card, ErrorState, formatDateTime } from '@aptura/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';

/** Upcoming calls only. The home owner places the `home-calls` slot alongside current work. */
export default function HomeCallsSlot(_: PageProps) {
  const { rpc, query } = usePrivateApi();
  const calls = useQuery(
    query(['calls', 'mine'], (api, signal) => api.calls.mine.query(undefined, { signal })),
  );
  const download = useMutation({
    mutationFn: async (callId: string) => rpc.calls.ics.query({ callId }),
    onSuccess: (file) => {
      const blob = new Blob([file.content], { type: file.contentType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.filename;
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  if (calls.isPending) return null;
  if (calls.isError) {
    return (
      <ErrorState
        title="Could not load your calls"
        message={describeProblem(calls.error).message}
        onRetry={() => calls.refetch()}
      />
    );
  }
  if (calls.data.calls.length === 0) return null;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <section id="calls" aria-labelledby="home-calls-heading" className="flex flex-col gap-3">
      <h2 id="home-calls-heading" className="font-heading text-2xl">
        Upcoming calls
      </h2>
      <p className="text-sm text-ink-muted">Times shown in {zone}.</p>
      <div className="grid gap-3">
        {calls.data.calls.map((call) => (
          <Card key={call.id} className="flex flex-col gap-3">
            <div>
              <h3 className="font-heading text-lg">{call.title}</h3>
              <p className="text-sm text-ink-muted">{call.projectName}</p>
            </div>
            <p>
              {formatDateTime(call.startsAt, { timeZone: zone })}
              {' · '}
              {call.durationMinutes} minutes
            </p>
            <div className="flex flex-wrap gap-2">
              {call.joinUrl === null ? (
                <span className="text-sm text-ink-muted">Link to follow</span>
              ) : (
                <ButtonLink href={call.joinUrl}>Join call</ButtonLink>
              )}
              <Button onClick={() => download.mutate(call.id)}>Add to calendar</Button>
              <ButtonLink href={call.googleCalendarUrl}>Google Calendar</ButtonLink>
            </div>
          </Card>
        ))}
      </div>
    </section>
  );
}
