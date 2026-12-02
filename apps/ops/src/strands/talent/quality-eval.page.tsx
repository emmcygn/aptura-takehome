import {
  ActionRow,
  Badge,
  Button,
  Card,
  cohensKappa,
  judgeTrust,
  Loading,
  TextLink,
  TextSkeleton,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { QualityNav } from './quality.page';
import {
  FALLBACK_LABELS,
  usd,
  type QualityClaudeEval,
  type QualityClaudeRow,
} from './quality-support';
import { AccessBoundary, LoadProblem } from './talent-support';

const CATEGORY_LABELS = {
  good: 'Good work',
  mediocre: 'So-so work',
  poor: 'Poor work',
  late_joiner: 'Borderline (joined late)',
  injection: 'Tries to trick the AI',
} as const;

/** The stand-in scorer has a code name; say what it is. */
function assessorName(name: string) {
  return name.startsWith('fake')
    ? `${name} (a rules-based stand-in, not a real AI)`
    : name.startsWith('claude')
      ? `${name} (Claude)`
      : name;
}

/** Plain words for the numbers on this page, for staff outside the field. */
function Glossary() {
  const terms = [
    [
      'Agreement score (κ, "kappa")',
      'How often the AI and a person give the same pass or fail, after taking out the matches you would get by luck. 1 is perfect, 0 is no better than chance. We trust the AI at 0.6 or more.',
    ],
    [
      'Same pass/fail',
      'The share of samples where the AI and the person both passed it or both failed it.',
    ],
    ['Pass', 'A score of 3 out of 5 or more.'],
    ['Difference', "How far apart the person's and the AI's scores are, out of 5."],
    [
      'Samples',
      'Made-up pieces of expert work that a person has already scored. No real work is used.',
    ],
  ] as const;
  return (
    <details className="rounded-lg border border-line p-3">
      <summary className="cursor-pointer font-medium">What these numbers mean</summary>
      <dl className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-[12rem_minmax(0,1fr)]">
        {terms.map(([term, meaning]) => (
          <div key={term} className="contents">
            <dt className="font-medium">{term}</dt>
            <dd className="text-ink-muted">{meaning}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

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
          <p className="text-ink-muted">
            An AI scores expert work so ops doesn&apos;t have to read every piece. This page checks
            the AI against people: both scored the same made-up samples, and we compare the results.
          </p>
          <Card className="flex min-w-0 flex-col gap-2">
            <h2 className="font-heading text-xl">Can we trust the AI judge?</h2>
            <p>
              <Badge
                tone={
                  suite.data.trusted ? 'success' : suite.data.provisional ? 'warning' : 'danger'
                }
              >
                {suite.data.badge}
              </Badge>
            </p>
            <p>
              {suite.data.trusted ? 'Yes. ' : 'Not yet. '}
              The AI gave the same pass or fail as a person on{' '}
              <span className="font-medium tabular-nums">
                {suite.data.observedAgreement}%
              </span> of {suite.data.labels} samples. Its agreement score is{' '}
              <span className="font-medium tabular-nums">{suite.data.kappa.toFixed(2)}</span>; we
              trust it from 0.6, once at least 200 samples are labelled.
            </p>
            <p className="text-ink-muted">
              Scored by: <span className="font-medium">{assessorName(suite.data.assessor)}</span>.
            </p>
            <p className="text-ink-muted">{suite.data.summary}</p>
            <p className="text-ink-muted">
              Every sample is made up. When the AI and a person disagree, the person decides.
            </p>
            <Glossary />
          </Card>
          <Card className="flex min-w-0 flex-col gap-2">
            <h2 className="font-heading text-xl">Change how work is scored</h2>
            <p>
              The rubric is the checklist the AI scores against: what to look for and what each
              score means. Edit it, try it on samples, then publish a new version.
            </p>
            <p>
              <TextLink href="/quality/rubrics">Open the rubric editor</TextLink>
            </p>
          </Card>
          <ClaudeRun />
          <Card className="flex min-w-0 flex-col gap-2">
            <h2 className="font-heading text-xl">How close the AI was, by kind of work</h2>
            <div className="min-w-0 overflow-x-auto">
              <table className="w-full border-collapse text-left tabular-nums">
                <caption className="sr-only">How close the AI was, by kind of work</caption>
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th scope="col" className="py-1 pr-4 font-medium">
                      Kind of work
                    </th>
                    <th scope="col" className="py-1 pr-4 text-right font-medium">
                      Person&apos;s average
                    </th>
                    <th scope="col" className="py-1 pr-4 text-right font-medium">
                      AI&apos;s average
                    </th>
                    <th scope="col" className="py-1 text-right font-medium">
                      Same pass/fail
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {suite.data.byCategory.map((row) => (
                    <tr key={row.category} className="border-b border-line-soft last:border-b-0">
                      <th scope="row" className="py-1 pr-4 font-medium">
                        {CATEGORY_LABELS[row.category]}
                      </th>
                      <td className="py-1 pr-4 text-right">{row.humanMean} / 5</td>
                      <td className="py-1 pr-4 text-right">{row.aiMean} / 5</td>
                      <td className="py-1 text-right">{row.agreement}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <h2 className="font-heading text-xl">Each sample</h2>
          <ul aria-label="Samples" className="flex list-none flex-col gap-3 p-0">
            {suite.data.rows.map((row) => (
              <li key={row.id}>
                <Card className="flex min-w-0 flex-col gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium">Sample {row.id}</span>
                    <Badge>{CATEGORY_LABELS[row.category]}</Badge>
                    <Badge tone={row.agree ? 'success' : 'warning'}>
                      {row.agree ? 'Agree' : 'Disagree'}
                    </Badge>
                  </div>
                  <p className="text-ink-muted wrap-anywhere">
                    <span className="font-medium">The task:</span> {row.task}
                  </p>
                  <p className="wrap-anywhere">
                    <span className="font-medium">What the expert wrote:</span> {row.output}
                  </p>
                  <p className="tabular-nums">
                    Person scored {row.humanScore} / 5 ({row.humanPass ? 'pass' : 'fail'}) · AI
                    scored {row.aiScore.toFixed(1)} / 5 ({row.aiPass ? 'pass' : 'fail'}) ·
                    difference {row.gap}
                  </p>
                  <p className="text-ink-muted wrap-anywhere">
                    <span className="font-medium">Why the AI scored it this way:</span>{' '}
                    {row.rationale}
                  </p>
                </Card>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/**
 * "Run with Claude": grades the made-up samples one request at a time, so
 * each stays inside the API's deadline, and shows Claude against the human
 * scores as the rows arrive. Capped per run; the cost is shown before and
 * after.
 */
function ClaudeRun() {
  const scope = usePrivateApi();
  const plan = useQuery({
    ...scope.query(['quality', 'claude-eval'], (rpc, signal) =>
      rpc.quality.claudeEval.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  return (
    <Card className="flex min-w-0 flex-col gap-2">
      <h2 className="font-heading text-xl">Run with Claude</h2>
      {plan.isPending ? (
        <TextSkeleton />
      ) : plan.isError ? (
        <LoadProblem error={plan.error} subject="the Claude run" onRetry={() => plan.refetch()} />
      ) : (
        <ClaudeRunBody plan={plan.data} />
      )}
    </Card>
  );
}

function ClaudeRunBody({ plan }: { plan: QualityClaudeEval }) {
  const scope = usePrivateApi();
  const [rows, setRows] = useState<QualityClaudeRow[]>([]);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const stop = useRef(false);
  const total = plan.sampleIds.length;

  async function run() {
    stop.current = false;
    setRunning(true);
    setProblem(null);
    setRows([]);
    try {
      for (const sampleId of plan.sampleIds) {
        if (stop.current) break;
        const row = await scope.rpc.quality.claudeEvalSample.mutate({ sampleId });
        setRows((done) => [...done, row]);
      }
    } catch (error) {
      setProblem(describeProblem(error).message);
    } finally {
      setRunning(false);
    }
  }

  const agreement = cohensKappa(rows.map(({ aiPass, humanPass }) => ({ a: aiPass, b: humanPass })));
  const trust = judgeTrust(agreement.kappa, agreement.n);
  const spent = rows.reduce((sum, row) => sum + row.usd, 0);
  const fallbacks = rows.filter(({ fallback }) => fallback !== null).length;
  const byClaude = rows.length - fallbacks;

  return (
    <>
      <p>
        Model <span className="font-medium">{plan.model}</span>, one call per sample, at most{' '}
        {plan.maxSamples} samples a run. This run: {total} samples, about{' '}
        <span className="font-medium tabular-nums">{usd(plan.estimate.typicalUsd)}</span> (at most{' '}
        {usd(plan.estimate.maxUsd)} if every reply used its whole budget and was retried).
      </p>
      {!plan.enabled && (
        <p className="text-ink-muted">
          Claude is off on this deployment
          {plan.reason === 'no_key' ? ' (no API key)' : ''}. Set QUALITY_ASSESSOR=claude and
          ANTHROPIC_API_KEY to turn it on.
        </p>
      )}
      <ActionRow>
        <Button
          variant="primary"
          onClick={run}
          disabled={!plan.enabled || running}
          loadingLabel="Grading with Claude…"
        >
          Run with Claude
        </Button>
        {running && (
          <Button variant="ghost" onClick={() => (stop.current = true)}>
            Stop after this sample
          </Button>
        )}
      </ActionRow>
      {problem !== null && <p role="alert">{problem}</p>}
      {rows.length > 0 && (
        <>
          <p aria-live="polite" className="tabular-nums">
            {rows.length} of {total} graded · Claude graded {byClaude}
            {fallbacks > 0 ? `, the rules-based stand-in did ${fallbacks}` : ''} · spent{' '}
            {usd(spent)} ({rows.reduce((sum, row) => sum + row.inputTokens, 0)} input,{' '}
            {rows.reduce((sum, row) => sum + row.outputTokens, 0)} output tokens)
          </p>
          <p>
            Claude against the people&apos;s scores: same pass/fail on{' '}
            {Math.round(agreement.observed * 100)}%, agreement score (κ){' '}
            <span className="font-medium tabular-nums">{agreement.kappa.toFixed(2)}</span>.{' '}
            <Badge tone={trust.trusted ? 'success' : trust.provisional ? 'warning' : 'danger'}>
              Claude: {trust.badge}
            </Badge>
          </p>
          <p className="text-ink-muted">{trust.summary}</p>
          <ul aria-label="Claude grades" className="flex list-none flex-col gap-1 p-0">
            {rows.map((row) => (
              <li key={row.id} className="flex min-w-0 flex-wrap items-center gap-2 tabular-nums">
                <span className="font-medium">{row.id}</span>
                <span>
                  Person {row.humanScore} / 5 · {row.assessor === 'claude' ? 'Claude' : 'Stand-in'}{' '}
                  {row.aiScore.toFixed(1)} / 5 ({row.aiPass ? 'pass' : 'fail'})
                </span>
                <Badge tone={row.agree ? 'success' : 'warning'}>
                  {row.agree ? 'Agree' : 'Disagree'}
                </Badge>
                {row.injectionSuspected && <Badge tone="danger">Injection attempt</Badge>}
                {row.fallback !== null && (
                  <Badge tone="neutral">
                    Stand-in used: {FALLBACK_LABELS[row.fallback] ?? row.fallback}
                  </Badge>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
