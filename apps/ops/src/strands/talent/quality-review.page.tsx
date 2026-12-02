import {
  ActionRow,
  Badge,
  Input,
  Button,
  Card,
  Checkbox,
  EmptyState,
  Field,
  Loading,
  Select,
  Textarea,
  TextLink,
  TextSkeleton,
  useToast,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { QualityNav } from './quality.page';
import { BandWhisker, TierBadge, type QualityReview, type Tier } from './quality-support';
import { AccessBoundary, isUuid, LoadProblem } from './talent-support';

export default function QualityReviewPage({ params }: PageProps) {
  const { assignmentId } = params;
  if (!isUuid(assignmentId)) {
    return <EmptyState title="We couldn't find this review" />;
  }
  return (
    <AccessBoundary key={assignmentId} subject="this review">
      <Review assignmentId={assignmentId} />
    </AccessBoundary>
  );
}

const SCORE_OPTIONS = [1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `${n} / 5` }));

/** Why a breach was marked (compliance C5). Mirrors `BREACH_REASONS` in the API. */
const BREACH_REASONS = [
  { value: 'shared_client_material', label: 'Shared client material' },
  { value: 'undisclosed_conflict', label: 'Undisclosed conflict of interest' },
  { value: 'mnpi_disclosure', label: 'Disclosed material non-public information' },
  {
    value: 'misrepresented_identity_or_credentials',
    label: 'Misrepresented identity or credentials',
  },
  { value: 'other', label: 'Other' },
] as const;
type BreachReason = (typeof BREACH_REASONS)[number]['value'];
const BREACH_NOTE_MIN = 10;

function Review({ assignmentId }: { assignmentId: string }) {
  const scope = usePrivateApi();
  const review = useQuery({
    ...scope.query(['quality', 'review', assignmentId], (rpc, signal) =>
      rpc.quality.review.query({ assignmentId }, { signal }),
    ),
    gcTime: 0,
  });
  if (review.isPending) {
    return (
      <Loading label="Loading the review…">
        <TextSkeleton />
      </Loading>
    );
  }
  if (review.isError) {
    return (
      <LoadProblem error={review.error} subject="this review" onRetry={() => review.refetch()} />
    );
  }
  return <ReviewView data={review.data} onSaved={() => review.refetch()} />;
}

function ReviewView({ data, onSaved }: { data: QualityReview; onSaved: () => unknown }) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="" />
      <Card className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="font-heading text-xl wrap-anywhere">{data.expertName}</h2>
          <TierBadge tier={data.tier} />
          {data.override !== null && <Badge>Set by a person</Badge>}
          {data.complianceBreach && <Badge tone="danger">Compliance breach</Badge>}
          {data.metrics.joinedLate && <Badge tone="info">Late joiner</Badge>}
        </div>
        <p className="text-ink-muted wrap-anywhere">
          {data.projectName} · {data.metrics.submitted} tasks handed in · {data.metrics.activeDays}{' '}
          active days · gold {data.metrics.goldCorrect}/{data.metrics.goldItems} · reviewed{' '}
          {data.metrics.reviewedTasks}
        </p>
        <BandWhisker
          composite={data.composite}
          bandLow={data.bandLow}
          bandHigh={data.bandHigh}
          explain={data.decidedBy}
        />
        <p>
          <span className="font-medium">Why this tier: </span>
          {data.decidedBy}
          {data.override !== null &&
            ` A person set it to ${data.override.tier.label} (rules said ${data.computedTier.label}).`}
        </p>
        {data.reasons.length > 0 && (
          <ul aria-label="Reasons" className="flex list-none flex-col gap-1 p-0">
            {data.reasons.map((reason) => (
              <li key={reason.code}>
                <span className="font-medium">{reason.code}</span>: {reason.label}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex min-w-0 flex-col gap-3">
        <h2 className="font-heading text-xl">Dimensions</h2>
        <ul aria-label="Dimensions" className="flex list-none flex-col gap-2 p-0">
          {data.dimensions.map((dimension) => (
            <li key={dimension.key} className="flex min-w-0 flex-col gap-1">
              <span className="flex flex-wrap justify-between gap-2">
                <span>
                  {dimension.label}{' '}
                  <span className="text-ink-muted">(weight {dimension.weight})</span>
                </span>
                <span className="text-ink-muted tabular-nums">
                  raw {dimension.observed === null ? '–' : dimension.observed.toFixed(0)} → shrunk{' '}
                  {dimension.shrunk.toFixed(0)} · n {dimension.n}
                </span>
              </span>
              <span
                role="img"
                aria-label={`${dimension.label}: ${dimension.shrunk.toFixed(0)} out of 100`}
                className="relative block h-2 w-full rounded-full bg-line-soft"
              >
                <span
                  className="absolute top-0 h-2 rounded-full bg-ink/30"
                  style={{
                    left: `${dimension.low}%`,
                    width: `${Math.max(1, dimension.high - dimension.low)}%`,
                  }}
                />
                <span
                  className="absolute top-0 h-2 w-1 rounded-full bg-ink"
                  style={{ left: `${dimension.shrunk}%` }}
                />
              </span>
            </li>
          ))}
        </ul>
      </Card>

      <Card className="flex min-w-0 flex-col gap-1">
        <h2 className="font-heading text-xl">AI judge calibration for this project</h2>
        <p>
          Cohen&apos;s κ {data.agreement.kappa.toFixed(2)} on {data.agreement.labels} labels (AI
          pass against a human score of 3 or more).
        </p>
        <p>
          <Badge
            tone={
              data.agreement.trusted ? 'success' : data.agreement.provisional ? 'warning' : 'danger'
            }
          >
            {data.agreement.badge}
          </Badge>
        </p>
        <p className={data.agreement.trusted ? '' : 'font-medium'}>{data.agreement.summary}</p>
        <p>
          <TextLink href="/quality/eval">See the eval suite</TextLink>
        </p>
      </Card>

      <ReviewForm data={data} onSaved={onSaved} />
      <OverrideForm data={data} onSaved={onSaved} />
    </div>
  );
}

function ReviewForm({ data, onSaved }: { data: QualityReview; onSaved: () => unknown }) {
  const scope = usePrivateApi();
  const toast = useToast();
  const [scores, setScores] = useState<Record<string, string>>({});
  const [breach, setBreach] = useState(data.complianceBreach);
  const [breachReason, setBreachReason] = useState<BreachReason | ''>('');
  const [breachNote, setBreachNote] = useState('');
  const [evidence, setEvidence] = useState('');
  const [breachProblem, setBreachProblem] = useState<string | null>(null);
  // Only a new breach asks why. One already on the record stays as it is.
  const newBreach = breach && !data.complianceBreach;

  async function save() {
    const chosen = Object.entries(scores)
      .filter(([, value]) => value !== '')
      .map(([sampleId, value]) => ({ sampleId, score: Number(value) }));
    if (newBreach && (breachReason === '' || breachNote.trim().length < BREACH_NOTE_MIN)) {
      setBreachProblem(
        `Choose a reason and say what happened, in at least ${BREACH_NOTE_MIN} characters.`,
      );
      return;
    }
    setBreachProblem(null);
    try {
      const result = await scope.rpc.quality.submitReview.mutate({
        assignmentId: data.assignmentId,
        scores: chosen,
        complianceBreach: breach,
        ...(newBreach && breachReason !== ''
          ? {
              breach: {
                reason: breachReason,
                note: breachNote.trim(),
                ...(evidence.trim() === '' ? {} : { evidenceUrl: evidence.trim() }),
              },
            }
          : {}),
      });
      toast({ tone: 'success', title: `Review saved. Tier: ${result.tier.label}` });
      setScores({});
      await onSaved();
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <h2 className="font-heading text-xl">Work samples and ops review</h2>
      <p className="text-ink-muted">
        Score each piece of work from 1 to 5. The AI assessor&apos;s grade is shown beside yours;
        you decide.
      </p>
      <ul aria-label="Work samples" className="flex list-none flex-col gap-3 p-0">
        {data.samples.map((sample) => (
          <li
            key={sample.id}
            className="flex min-w-0 flex-col gap-1 border-t border-line-soft pt-3"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-medium">{sample.taskRef}</span>
              {sample.goldCorrect !== null && (
                <Badge tone={sample.goldCorrect ? 'success' : 'danger'}>
                  {sample.goldCorrect ? 'Gold: correct' : 'Gold: wrong'}
                </Badge>
              )}
              {sample.abandoned && <Badge tone="warning">Abandoned</Badge>}
              {sample.aiFlags
                .filter((flag) => flag !== 'no_reference')
                .map((flag) => (
                  <Badge key={flag} tone="warning">
                    AI: {flag.replace('_', ' ')}
                  </Badge>
                ))}
            </div>
            {sample.outputText !== null && (
              <p className="wrap-anywhere text-ink-muted">{sample.outputText}</p>
            )}
            <p className="tabular-nums">
              AI {sample.aiScore === null ? '–' : `${sample.aiScore.toFixed(1)} / 5`} · Human{' '}
              {sample.reviewerScore === null ? 'not reviewed' : `${sample.reviewerScore} / 5`}
            </p>
            {sample.reviewerScore === null && !sample.abandoned && (
              <Field label={`Your score for ${sample.taskRef}`}>
                <Select
                  placeholder="Choose a score"
                  options={SCORE_OPTIONS}
                  value={scores[sample.id] ?? ''}
                  onChange={(event) =>
                    setScores((current) => ({ ...current, [sample.id]: event.target.value }))
                  }
                />
              </Field>
            )}
          </li>
        ))}
      </ul>
      <Checkbox
        label="Compliance breach"
        hint="For example sharing client material. Always means do not re-staff, so it needs a reason and a note."
        checked={breach}
        onCheckedChange={(checked) => {
          setBreach(checked);
          setBreachProblem(null);
        }}
      />
      {newBreach && (
        <div className="flex min-w-0 flex-col gap-3 border-l-2 border-line pl-3">
          <Field label="Breach reason" required>
            <Select
              placeholder="Choose a reason"
              options={[...BREACH_REASONS]}
              value={breachReason}
              onChange={(event) => setBreachReason(event.target.value as BreachReason)}
            />
          </Field>
          <Field
            label="What happened"
            required
            hint={`At least ${BREACH_NOTE_MIN} characters. Saved as a note on the expert's record. Experts aren't shown it in the app, but notes are disclosed if they ask for their data, so stick to facts.`}
          >
            <Textarea
              rows={3}
              maxLength={2000}
              value={breachNote}
              onChange={(event) => setBreachNote(event.target.value)}
            />
          </Field>
          <Field label="Evidence link" optional hint="A link to where the evidence is kept.">
            <Input
              type="url"
              value={evidence}
              onChange={(event) => setEvidence(event.target.value)}
            />
          </Field>
        </div>
      )}
      {breachProblem && (
        <p role="alert" className="font-medium text-danger">
          {breachProblem}
        </p>
      )}
      <div>
        <Button variant="primary" loadingLabel="Saving…" onClick={save}>
          Save review
        </Button>
      </div>
    </Card>
  );
}

function OverrideForm({ data, onSaved }: { data: QualityReview; onSaved: () => unknown }) {
  const scope = usePrivateApi();
  const toast = useToast();
  const [tier, setTier] = useState<Tier | ''>(data.override?.tier.tier ?? '');
  const [reason, setReason] = useState(data.override?.reason ?? '');

  async function save(clear: boolean) {
    try {
      const result = await scope.rpc.quality.override.mutate({
        assignmentId: data.assignmentId,
        tier: clear || tier === '' ? null : tier,
        reason: clear ? null : reason,
      });
      toast({ tone: 'success', title: `Tier in force: ${result.tier.label}` });
      if (clear) {
        setTier('');
        setReason('');
      }
      await onSaved();
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  const tiers: { value: Tier; label: string }[] = [
    { value: 'restaff_priority', label: 'Re-staff priority' },
    { value: 'eligible', label: 'Eligible' },
    { value: 'needs_review', label: 'Needs review' },
    { value: 'provisional', label: 'Provisional' },
    { value: 'do_not_restaff', label: 'Do not re-staff' },
  ];
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <h2 className="font-heading text-xl">Override the tier</h2>
      <p className="text-ink-muted">
        A person can overrule the rules. Every override is logged with who and why. The expert
        isn&apos;t shown the note in the app, but it is disclosed if they ask for their data.
      </p>
      <Field label="Tier">
        <Select
          placeholder="Choose a tier"
          options={tiers}
          value={tier}
          onChange={(event) => setTier(event.target.value as Tier)}
        />
      </Field>
      <Field label="Why" hint="At least 10 characters.">
        <Textarea value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <ActionRow>
        <Button onClick={() => save(false)} loadingLabel="Saving…" disabled={tier === ''}>
          Save override
        </Button>
        {data.override !== null && (
          <Button variant="ghost" onClick={() => save(true)}>
            Clear override
          </Button>
        )}
      </ActionRow>
    </Card>
  );
}
