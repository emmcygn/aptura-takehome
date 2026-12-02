import { Badge, Card, Loading, TextSkeleton } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { QualityNav } from './quality.page';
import { AccessBoundary, LoadProblem } from './talent-support';

const CATEGORY_LABELS = {
  good: 'Good',
  mediocre: 'Mediocre',
  poor: 'Poor',
  late_joiner: 'Borderline late joiner',
} as const;

/** The AI judge against made-up, human-scored work samples. */
export default function QualityEvalPage(_props: PageProps) {
  return (
    <AccessBoundary subject="the eval suite">
      <EvalSuite />
    </AccessBoundary>
  );
}

function EvalSuite() {
  const scope = usePrivateApi();
  const suite = useQuery({
    ...scope.query(['quality', 'eval'], (rpc, signal) =>
      rpc.quality.evalSuite.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="/quality/eval" />
      {suite.isPending ? (
        <Loading label="Grading the samples…">
          <TextSkeleton />
        </Loading>
      ) : suite.isError ? (
        <LoadProblem error={suite.error} subject="the eval suite" onRetry={() => suite.refetch()} />
      ) : (
        <>
          <Card className="flex min-w-0 flex-col gap-2">
            <h2 className="font-heading text-xl">Can we trust the AI judge?</h2>
            <p>
              Assessor: <span className="font-medium">{suite.data.assessor}</span>. Cohen&apos;s κ{' '}
              <span className="font-medium tabular-nums">{suite.data.kappa.toFixed(2)}</span> on{' '}
              {suite.data.labels} labels; raw agreement {suite.data.observedAgreement}%.
            </p>
            <p>
              <Badge tone={suite.data.trusted ? 'success' : 'danger'}>
                {suite.data.trusted ? 'Trusted (κ ≥ 0.6)' : 'Not trusted (κ < 0.6)'}
              </Badge>
            </p>
            <p className="text-ink-muted">{suite.data.summary}</p>
            <p className="text-ink-muted">
              Every sample is made up. Pass means a human score of 3 or more. Humans always decide
              when the two disagree.
            </p>
          </Card>
          <Card className="flex min-w-0 flex-col gap-2">
            <h2 className="font-heading text-xl">By kind of work</h2>
            <ul aria-label="By kind of work" className="flex list-none flex-col gap-1 p-0">
              {suite.data.byCategory.map((row) => (
                <li key={row.category} className="tabular-nums">
                  <span className="font-medium">{CATEGORY_LABELS[row.category]}</span>: human{' '}
                  {row.humanMean} / 5, AI {row.aiMean} / 5, agree {row.agreement}%
                </li>
              ))}
            </ul>
          </Card>
          <ul aria-label="Samples" className="flex list-none flex-col gap-3 p-0">
            {suite.data.rows.map((row) => (
              <li key={row.id}>
                <Card className="flex min-w-0 flex-col gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium">{row.id}</span>
                    <Badge>{CATEGORY_LABELS[row.category]}</Badge>
                    <Badge tone={row.agree ? 'success' : 'warning'}>
                      {row.agree ? 'Agree' : 'Disagree'}
                    </Badge>
                  </div>
                  <p className="text-ink-muted wrap-anywhere">{row.task}</p>
                  <p className="wrap-anywhere">{row.output}</p>
                  <p className="tabular-nums">
                    Human {row.humanScore} / 5 ({row.humanPass ? 'pass' : 'fail'}) · AI{' '}
                    {row.aiScore.toFixed(1)} / 5 ({row.aiPass ? 'pass' : 'fail'}) · gap {row.gap}
                  </p>
                  <p className="text-ink-muted wrap-anywhere">{row.rationale}</p>
                </Card>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
