import { ActionRow, Button, ButtonLink, Card, CardSkeleton, ErrorState, Loading } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { AccessGate, jobQuery } from '../pipeline/access';
import { isGone, problemText } from '../pipeline/application-text';
import { scorePractice, selectPracticeSet, type PracticeSet } from './sets';

function Practice({ jobId }: { jobId: string }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const job = useQuery(jobQuery(scope, cache, jobId));

  if (job.data === undefined) {
    if (!job.isError) {
      return (
        <Loading label="Loading practice…">
          <CardSkeleton />
        </Loading>
      );
    }
    return isGone(job.error) ? (
      <ErrorState
        title="This practice is unavailable"
        message="The job may have closed or been paused."
      />
    ) : (
      <ErrorState
        title="Could not load practice"
        message={problemText(job.error)}
        onRetry={() => job.refetch()}
      />
    );
  }

  return (
    <PracticeSetView
      set={selectPracticeSet(job.data.domains)}
      jobId={jobId}
      jobTitle={job.data.title}
    />
  );
}

function PracticeSetView({
  set,
  jobId,
  jobTitle,
}: {
  set: PracticeSet;
  jobId: string;
  jobTitle: string;
}) {
  const [index, setIndex] = useState(0);
  const [choice, setChoice] = useState<boolean | null>(null);
  const [why, setWhy] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [answers, setAnswers] = useState<Readonly<Record<string, boolean>>>({});
  const verdict = useRef<HTMLDivElement>(null);
  const item = set.items[index];

  useEffect(() => {
    if (revealed) verdict.current?.focus();
  }, [revealed]);

  if (item === undefined) {
    const matches = scorePractice(set.items, answers);
    return (
      <Card title="Practice complete">
        <div className="flex flex-col gap-4">
          <p className="text-lg font-medium" role="status">
            You matched our reviewers on {matches} of {set.items.length}.
          </p>
          <p>People who pass usually match 4 or more.</p>
          <ButtonLink className="self-start" href={`/opportunities/${jobId}`}>
            Back to opportunity
          </ButtonLink>
        </div>
      </Card>
    );
  }
  const itemId = item.id;

  function reveal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (choice === null) return;
    setAnswers((current) => ({ ...current, [itemId]: choice }));
    setRevealed(true);
  }

  function next() {
    setIndex((current) => current + 1);
    setChoice(null);
    setWhy('');
    setRevealed(false);
  }

  return (
    <Card title={set.title} description={`${jobTitle} · Item ${index + 1} of ${set.items.length}`}>
      <form className="flex flex-col gap-5" onSubmit={reveal}>
        <div className="flex flex-col gap-2">
          <h2 className="font-medium">Sample task</h2>
          <p className="whitespace-pre-line">{item.prompt}</p>
        </div>
        <div className="rounded-lg bg-subtle p-4">
          <h3 className="font-medium">Files provided</h3>
          <p className="mt-1 text-[0.875rem] text-ink-muted">{item.files}</p>
        </div>
        <fieldset className="flex flex-col gap-3" disabled={revealed}>
          <legend className="font-medium">Would a current AI model fail this task?</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            {([true, false] as const).map((value) => (
              <label key={String(value)} className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`model-fail-${item.id}`}
                  value={String(value)}
                  checked={choice === value}
                  onChange={() => setChoice(value)}
                  required
                />
                {value ? 'Yes' : 'No'}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex flex-col gap-2 font-medium">
          Why, in one line
          <input
            className="min-h-11 rounded-md border border-line bg-canvas px-3 py-2 font-normal"
            value={why}
            onChange={(event) => setWhy(event.target.value)}
            disabled={revealed}
            required
            maxLength={240}
          />
        </label>
        {!revealed && (
          <ActionRow>
            <Button type="submit" variant="primary">
              Reveal reviewer verdict
            </Button>
          </ActionRow>
        )}
      </form>
      {revealed && (
        <div
          ref={verdict}
          tabIndex={-1}
          className="mt-5 flex flex-col gap-2 rounded-lg border border-line bg-subtle p-4 outline-none focus-visible:ring-2 focus-visible:ring-brand"
          aria-live="polite"
        >
          <h2 className="font-heading text-xl">
            Reviewer verdict: {item.modelWouldFail ? 'Yes' : 'No'}
          </h2>
          <p>{item.reasoning}</p>
          <ActionRow>
            <Button variant="primary" onClick={next}>
              {index === set.items.length - 1 ? 'See my match count' : 'Next item'}
            </Button>
          </ActionRow>
        </div>
      )}
    </Card>
  );
}

export default function Page({ params }: PageProps) {
  const jobId = params['jobId'] ?? '';
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <div className="flex flex-col gap-2">
        <h2 className="font-heading text-[1.875rem] leading-tight tracking-[-0.01em]">
          Practice first
        </h2>
        <p className="text-ink-muted">
          Practice is private. Nothing is saved or sent, and it doesn&apos;t affect your
          application.
        </p>
      </div>
      <AccessGate
        key={jobId}
        title="Could not load practice"
        message="You can no longer see this job. Try again to load it."
      >
        <Practice jobId={jobId} />
      </AccessGate>
    </div>
  );
}
