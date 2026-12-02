import {
  ActionRow,
  Badge,
  blankLevels,
  Button,
  calibrationReport,
  Card,
  EmptyState,
  Field,
  Input,
  Loading,
  RUBRIC_LIMITS,
  Select,
  Tabs,
  Textarea,
  TextLink,
  TextSkeleton,
  useToast,
  validateRubric,
  type CalibrationInput,
  type RubricAnchor,
  type RubricContent,
  type RubricCriterion,
  type RubricGate,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { QualityNav } from './quality.page';
import {
  FALLBACK_LABELS,
  usd,
  type QualityCalibration,
  type QualityRubric,
  type QualityRubricScore,
} from './quality-support';
import { AccessBoundary, isUuid, LoadProblem } from './talent-support';

type Version = QualityRubric['versions'][number];
type Claude = QualityRubric['claude'];

export default function QualityRubricPage({ params }: PageProps) {
  const { rubricId } = params;
  if (!isUuid(rubricId)) return <EmptyState title="We couldn't find this rubric" />;
  return (
    <AccessBoundary key={rubricId} subject="this rubric">
      <RubricEditor rubricId={rubricId} />
    </AccessBoundary>
  );
}

function RubricEditor({ rubricId }: { rubricId: string }) {
  const scope = usePrivateApi();
  const [versionId, setVersionId] = useState<string | null>(null);
  const rubric = useQuery({
    ...scope.query(['quality', 'rubric', rubricId], (rpc, signal) =>
      rpc.quality.rubric.query({ rubricId }, { signal }),
    ),
    gcTime: 0,
  });
  if (rubric.isPending) {
    return (
      <Loading label="Loading the rubric…">
        <TextSkeleton />
      </Loading>
    );
  }
  if (rubric.isError) {
    return (
      <LoadProblem error={rubric.error} subject="this rubric" onRetry={() => rubric.refetch()} />
    );
  }
  const { data } = rubric;
  const version = data.versions.find(({ id }) => id === versionId) ?? data.versions[0];
  if (version === undefined) return <EmptyState title="This rubric has no versions" />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="/quality/rubrics" />
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="font-heading text-2xl">{data.rubric.name}</h2>
        <p className="text-ink-muted">{data.rubric.scope}</p>
      </div>
      <Card className="flex min-w-0 flex-wrap items-end gap-3">
        <Field label="Version" className="min-w-48">
          <Select
            value={version.id}
            onChange={(event) => setVersionId(event.target.value)}
            options={data.versions.map((item) => ({
              value: item.id,
              label: `v${item.version} · ${
                item.locked ? `locked, ${item.scoreCount} scored` : 'draft'
              }`,
            }))}
          />
        </Field>
        {version.locked ? (
          <Badge tone="info">Locked: it has scored work, so it can&apos;t change</Badge>
        ) : (
          <Badge tone="neutral">Draft: editable until it scores something</Badge>
        )}
      </Card>
      <VersionView
        key={version.id}
        version={version}
        claude={data.claude}
        fairnessNotes={data.fairnessNotes}
        scores={data.scores.filter(({ versionId: id }) => id === version.id)}
        onChanged={async (nextVersionId) => {
          if (nextVersionId !== undefined) setVersionId(nextVersionId);
          await rubric.refetch();
        }}
      />
    </div>
  );
}

function VersionView({
  version,
  claude,
  fairnessNotes,
  scores,
  onChanged,
}: {
  version: Version;
  claude: Claude;
  fairnessNotes: string[];
  scores: QualityRubric['scores'];
  onChanged: (nextVersionId?: string) => Promise<unknown>;
}) {
  const [content, setContent] = useState<RubricContent>(version.content);
  const dirty = JSON.stringify(content) !== JSON.stringify(version.content);
  const savedCheck = validateRubric(version.content);
  const ready = !dirty && savedCheck.errors.length === 0;
  return (
    <Tabs
      label="Rubric"
      items={[
        {
          value: 'design',
          label: 'Design',
          content: (
            <Design
              version={version}
              content={content}
              setContent={setContent}
              dirty={dirty}
              fairnessNotes={fairnessNotes}
              onChanged={onChanged}
            />
          ),
        },
        {
          value: 'calibrate',
          label: 'Calibrate',
          count: version.content.anchors.length,
          content: <Calibrate version={version} claude={claude} ready={ready} dirty={dirty} />,
        },
        {
          value: 'score',
          label: 'Score work',
          count: scores.length,
          content: (
            <ScoreWork
              version={version}
              claude={claude}
              ready={ready}
              dirty={dirty}
              scores={scores}
              onScored={() => onChanged()}
            />
          ),
        },
      ]}
    />
  );
}

/* ---- Design ------------------------------------------------------------- */

const SCALE_STARTS = [0, 1].map((n) => ({ value: String(n), label: String(n) }));
const SCALE_ENDS = [1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: String(n) }));

function Design({
  version,
  content,
  setContent,
  dirty,
  fairnessNotes,
  onChanged,
}: {
  version: Version;
  content: RubricContent;
  setContent: (next: RubricContent) => void;
  dirty: boolean;
  fairnessNotes: string[];
  onChanged: (nextVersionId?: string) => Promise<unknown>;
}) {
  const scope = usePrivateApi();
  const toast = useToast();
  const check = validateRubric(content);
  const total = content.criteria.reduce((sum, { weight }) => sum + weight, 0);
  const update = (change: Partial<RubricContent>) => setContent({ ...content, ...change });

  async function save() {
    try {
      const result = await scope.rpc.quality.saveRubricVersion.mutate({
        versionId: version.id,
        content,
      });
      toast({
        tone: result.check.errors.length === 0 ? 'success' : 'info',
        title:
          result.check.errors.length === 0
            ? `Saved v${version.version}`
            : `Saved v${version.version} as a draft with ${result.check.errors.length} errors`,
      });
      await onChanged();
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  async function newVersion() {
    try {
      const result = await scope.rpc.quality.newRubricVersion.mutate({
        fromVersionId: version.id,
      });
      toast({ tone: 'success', title: `Made v${result.version}, a draft copy` });
      await onChanged(result.versionId);
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4 pt-4">
      <Checks check={check} total={total} />
      <ActionRow>
        {version.locked ? (
          <Button variant="primary" onClick={newVersion} loadingLabel="Copying…">
            New version from v{version.version}
          </Button>
        ) : (
          <Button variant="primary" onClick={save} loadingLabel="Saving…" disabled={!dirty}>
            Save v{version.version}
          </Button>
        )}
        {dirty && <Badge tone="warning">Unsaved changes</Badge>}
      </ActionRow>
      <fieldset disabled={version.locked} className="flex min-w-0 flex-col gap-4">
        <legend className="sr-only">Rubric v{version.version}</legend>
        <Card className="flex min-w-0 flex-col gap-3">
          <h2 className="font-heading text-xl">Task</h2>
          <Field label="What the expert is asked to do">
            <Textarea
              rows={2}
              value={content.task}
              maxLength={RUBRIC_LIMITS.task}
              onChange={(event) => update({ task: event.target.value })}
            />
          </Field>
          <Field label="Pass mark" hint="Overall score, 0–100, at or above which the work passes.">
            <Input
              type="number"
              min={1}
              max={100}
              value={content.passMark}
              onChange={(event) => update({ passMark: Number(event.target.value) })}
            />
          </Field>
        </Card>
        <h2 className="font-heading text-xl">Criteria</h2>
        {content.criteria.map((criterion, index) => (
          <CriterionEditor
            key={index}
            index={index}
            criterion={criterion}
            onChange={(next) =>
              update({ criteria: content.criteria.map((c, i) => (i === index ? next : c)) })
            }
            onRemove={() => update({ criteria: content.criteria.filter((_, i) => i !== index) })}
          />
        ))}
        <div>
          <Button
            disabled={content.criteria.length >= RUBRIC_LIMITS.criteria}
            onClick={() =>
              update({
                criteria: [
                  ...content.criteria,
                  {
                    key: `criterion_${content.criteria.length + 1}`,
                    name: '',
                    description: '',
                    weight: 0,
                    scaleMin: 1,
                    scaleMax: 4,
                    levels: blankLevels(1, 4),
                  },
                ],
              })
            }
          >
            Add a criterion
          </Button>
        </div>
        <h2 className="font-heading text-xl">Anchors</h2>
        <p className="text-ink-muted">
          Example answers placed on the rubric. Tag each with the level it shows on every criterion.
          Include one near the top and one near the bottom of each scale.
        </p>
        {content.anchors.map((anchor, index) => (
          <AnchorEditor
            key={index}
            index={index}
            anchor={anchor}
            criteria={content.criteria}
            onChange={(next) =>
              update({ anchors: content.anchors.map((a, i) => (i === index ? next : a)) })
            }
            onRemove={() => update({ anchors: content.anchors.filter((_, i) => i !== index) })}
          />
        ))}
        <div>
          <Button
            disabled={content.anchors.length >= RUBRIC_LIMITS.anchors}
            onClick={() =>
              update({
                anchors: [
                  ...content.anchors,
                  {
                    key: `anchor_${content.anchors.length + 1}`,
                    title: '',
                    text: '',
                    note: '',
                    levels: Object.fromEntries(
                      content.criteria.map(({ key, scaleMin }) => [key, scaleMin]),
                    ),
                  },
                ],
              })
            }
          >
            Add an anchor
          </Button>
        </div>
        <h2 className="font-heading text-xl">Hard gates</h2>
        <p className="text-ink-muted">
          A gate isn&apos;t weighed against the criteria: if the work shows it, the score is 0 and
          the work fails, like a compliance breach means Do not re-staff.
        </p>
        {content.gates.map((gate, index) => (
          <GateEditor
            key={index}
            index={index}
            gate={gate}
            onChange={(next) =>
              update({ gates: content.gates.map((g, i) => (i === index ? next : g)) })
            }
            onRemove={() => update({ gates: content.gates.filter((_, i) => i !== index) })}
          />
        ))}
        <div>
          <Button
            disabled={content.gates.length >= RUBRIC_LIMITS.gates}
            onClick={() =>
              update({
                gates: [
                  ...content.gates,
                  {
                    key: `gate_${content.gates.length + 1}`,
                    label: '',
                    description: '',
                    signals: [],
                  },
                ],
              })
            }
          >
            Add a hard gate
          </Button>
        </div>
      </fieldset>
      <Card className="flex min-w-0 flex-col gap-2">
        <h2 className="font-heading text-xl">Late joiners and small samples</h2>
        <p className="text-ink-muted">
          These rules come from the re-staff tiers and apply to every rubric. They can&apos;t be
          changed here.
        </p>
        <ul aria-label="Fairness rules" className="flex list-disc flex-col gap-1 pl-5">
          {fairnessNotes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function Checks({ check, total }: { check: ReturnType<typeof validateRubric>; total: number }) {
  return (
    <Card title="Rubric checks" className="flex min-w-0 flex-col gap-2">
      <p className="tabular-nums">
        Weights add up to <span className="font-medium">{total}</span> of 100.{' '}
        {check.errors.length === 0 ? (
          <Badge tone="success">Ready to score</Badge>
        ) : (
          <Badge tone="danger">
            {check.errors.length} {check.errors.length === 1 ? 'error' : 'errors'}
          </Badge>
        )}{' '}
        {check.warnings.length > 0 && (
          <Badge tone="warning">
            {check.warnings.length} {check.warnings.length === 1 ? 'warning' : 'warnings'}
          </Badge>
        )}
      </p>
      {check.errors.length > 0 && (
        <ul aria-label="Errors" className="flex list-disc flex-col gap-1 pl-5">
          {check.errors.map((issue) => (
            <li key={`${issue.path}-${issue.code}`}>{issue.message}</li>
          ))}
        </ul>
      )}
      {check.warnings.length > 0 && (
        <ul aria-label="Warnings" className="flex list-disc flex-col gap-1 pl-5 text-ink-muted">
          {check.warnings.map((issue) => (
            <li key={`${issue.path}-${issue.code}`}>{issue.message}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function CriterionEditor({
  index,
  criterion,
  onChange,
  onRemove,
}: {
  index: number;
  criterion: RubricCriterion;
  onChange: (next: RubricCriterion) => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const set = (change: Partial<RubricCriterion>) => onChange({ ...criterion, ...change });
  const rescale = (scaleMin: number, scaleMax: number) => {
    const old = new Map(criterion.levels.map(({ score, descriptor }) => [score, descriptor]));
    set({
      scaleMin,
      scaleMax,
      levels: blankLevels(scaleMin, scaleMax).map(({ score }) => ({
        score,
        descriptor: old.get(score) ?? '',
      })),
    });
  };
  const levels = [...criterion.levels].sort((a, b) => b.score - a.score);
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="font-heading text-lg">
          {criterion.name.trim() === '' ? `Criterion ${n}` : criterion.name}
        </h3>
        <Button variant="ghost" onClick={onRemove}>
          Remove criterion {n}
        </Button>
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label={`Criterion ${n} name`}>
          <Input
            value={criterion.name}
            maxLength={RUBRIC_LIMITS.name}
            onChange={(event) => set({ name: event.target.value })}
          />
        </Field>
        <Field label={`Criterion ${n} key`} hint="Lower-case letters, digits and _.">
          <Input value={criterion.key} onChange={(event) => set({ key: event.target.value })} />
        </Field>
      </div>
      <Field
        label={`Criterion ${n} description`}
        hint="One thing only, so a flaw costs points once."
      >
        <Textarea
          rows={2}
          value={criterion.description}
          maxLength={RUBRIC_LIMITS.description}
          onChange={(event) => set({ description: event.target.value })}
        />
      </Field>
      <div className="grid min-w-0 gap-3 sm:grid-cols-3">
        <Field label={`Criterion ${n} weight`} hint="Percent. All weights add up to 100.">
          <Input
            type="number"
            min={0}
            max={100}
            value={criterion.weight}
            onChange={(event) => set({ weight: Number(event.target.value) })}
          />
        </Field>
        <Field label={`Criterion ${n} lowest level`}>
          <Select
            value={String(criterion.scaleMin)}
            options={SCALE_STARTS}
            onChange={(event) => rescale(Number(event.target.value), criterion.scaleMax)}
          />
        </Field>
        <Field label={`Criterion ${n} highest level`}>
          <Select
            value={String(criterion.scaleMax)}
            options={SCALE_ENDS}
            onChange={(event) => rescale(criterion.scaleMin, Number(event.target.value))}
          />
        </Field>
      </div>
      <p className="text-ink-muted">
        Describe what a reviewer would see in the work at each level, not how good it is.
      </p>
      {levels.map((level) => (
        <Field key={level.score} label={`Criterion ${n}, level ${level.score}`}>
          <Textarea
            rows={2}
            value={level.descriptor}
            maxLength={RUBRIC_LIMITS.descriptor}
            onChange={(event) =>
              set({
                levels: criterion.levels.map((item) =>
                  item.score === level.score ? { ...item, descriptor: event.target.value } : item,
                ),
              })
            }
          />
        </Field>
      ))}
    </Card>
  );
}

function levelOptions(criterion: RubricCriterion) {
  return blankLevels(criterion.scaleMin, criterion.scaleMax).map(({ score }) => ({
    value: String(score),
    label: String(score),
  }));
}

function AnchorEditor({
  index,
  anchor,
  criteria,
  onChange,
  onRemove,
}: {
  index: number;
  anchor: RubricAnchor;
  criteria: RubricCriterion[];
  onChange: (next: RubricAnchor) => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const set = (change: Partial<RubricAnchor>) => onChange({ ...anchor, ...change });
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="font-heading text-lg">
          {anchor.title.trim() === '' ? `Anchor ${n}` : anchor.title}
        </h3>
        <Button variant="ghost" onClick={onRemove}>
          Remove anchor {n}
        </Button>
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label={`Anchor ${n} title`}>
          <Input
            value={anchor.title}
            maxLength={RUBRIC_LIMITS.name}
            onChange={(event) => set({ title: event.target.value })}
          />
        </Field>
        <Field label={`Anchor ${n} key`}>
          <Input value={anchor.key} onChange={(event) => set({ key: event.target.value })} />
        </Field>
      </div>
      <Field label={`Anchor ${n} answer`} hint="Made up, or with every name removed.">
        <Textarea
          rows={4}
          value={anchor.text}
          maxLength={RUBRIC_LIMITS.anchorText}
          onChange={(event) => set({ text: event.target.value })}
        />
      </Field>
      <div className="grid min-w-0 gap-3 sm:grid-cols-4">
        {criteria.map((criterion) => (
          <Field
            key={criterion.key}
            label={`Anchor ${n} level for ${criterion.name.trim() || criterion.key}`}
          >
            <Select
              value={String(anchor.levels[criterion.key] ?? '')}
              placeholder="Pick a level"
              options={levelOptions(criterion)}
              onChange={(event) =>
                set({ levels: { ...anchor.levels, [criterion.key]: Number(event.target.value) } })
              }
            />
          </Field>
        ))}
      </div>
      <Field label={`Anchor ${n} note`} optional hint="Why it sits at these levels.">
        <Input
          value={anchor.note}
          maxLength={RUBRIC_LIMITS.note}
          onChange={(event) => set({ note: event.target.value })}
        />
      </Field>
    </Card>
  );
}

function GateEditor({
  index,
  gate,
  onChange,
  onRemove,
}: {
  index: number;
  gate: RubricGate;
  onChange: (next: RubricGate) => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const set = (change: Partial<RubricGate>) => onChange({ ...gate, ...change });
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="font-heading text-lg">
          {gate.label.trim() === '' ? `Gate ${n}` : gate.label}
        </h3>
        <Button variant="ghost" onClick={onRemove}>
          Remove gate {n}
        </Button>
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label={`Gate ${n} label`}>
          <Input value={gate.label} onChange={(event) => set({ label: event.target.value })} />
        </Field>
        <Field label={`Gate ${n} key`}>
          <Input value={gate.key} onChange={(event) => set({ key: event.target.value })} />
        </Field>
      </div>
      <Field label={`Gate ${n} description`} hint="What the work would show if this happened.">
        <Textarea
          rows={2}
          value={gate.description}
          onChange={(event) => set({ description: event.target.value })}
        />
      </Field>
      <Field
        label={`Gate ${n} signal phrases`}
        optional
        hint="Comma-separated. Only the offline fake uses these; Claude reads the description."
      >
        <Input
          value={gate.signals.join(', ')}
          onChange={(event) =>
            set({
              signals: event.target.value
                .split(',')
                .map((signal) => signal.trim())
                .filter((signal) => signal !== ''),
            })
          }
        />
      </Field>
    </Card>
  );
}

/* ---- Assessor choice ------------------------------------------------------- */

function AssessorSelect({
  claude,
  value,
  onChange,
}: {
  claude: Claude;
  value: 'fake' | 'claude';
  onChange: (value: 'fake' | 'claude') => void;
}) {
  return (
    <Field
      label="Assessor"
      hint={
        claude.enabled
          ? undefined
          : 'Claude is off here. Set QUALITY_ASSESSOR=claude and ANTHROPIC_API_KEY to use it.'
      }
    >
      <Select
        value={value}
        onChange={(event) => onChange(event.target.value as 'fake' | 'claude')}
        options={[
          { value: 'fake', label: 'Fake (offline, free)' },
          { value: 'claude', label: `Claude (${claude.model})`, disabled: !claude.enabled },
        ]}
      />
    </Field>
  );
}

function NotReady({ dirty }: { dirty: boolean }) {
  return (
    <p role="status" className="text-ink-muted">
      {dirty
        ? 'Save the rubric first: the assessor uses the saved version.'
        : 'Fix the rubric’s errors on the Design tab first.'}
    </p>
  );
}

/* ---- Calibrate ------------------------------------------------------------- */

function Calibrate({
  version,
  claude,
  ready,
  dirty,
}: {
  version: Version;
  claude: Claude;
  ready: boolean;
  dirty: boolean;
}) {
  const scope = usePrivateApi();
  const toast = useToast();
  const [assessor, setAssessor] = useState<'fake' | 'claude'>('fake');
  const [results, setResults] = useState<QualityCalibration[]>([]);
  const content = version.content;

  async function run() {
    setResults([]);
    try {
      for (const anchor of content.anchors) {
        const result = await scope.rpc.quality.calibrateAnchor.mutate({
          versionId: version.id,
          anchorKey: anchor.key,
          assessor,
        });
        setResults((done) => [...done, result]);
      }
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  const inputs: CalibrationInput[] = results.map(({ anchorKey, levels, gatesTripped }) => ({
    anchorKey,
    levels,
    gatesTripped,
  }));
  const report = calibrationReport(content, inputs);
  const spent = results.reduce(
    (sum, { usage }) => sum + (usage.inputTokens * 0.1 + usage.outputTokens * 0.5) / 1_000_000,
    0,
  );
  const name = (key: string) => content.criteria.find((c) => c.key === key)?.name ?? key;

  return (
    <div className="flex min-w-0 flex-col gap-4 pt-4">
      <Card className="flex min-w-0 flex-col gap-3">
        <h2 className="font-heading text-xl">Calibrate against the anchors</h2>
        <p className="text-ink-muted">
          The assessor grades each anchor without seeing it as an example, then this compares its
          levels with yours. Where it disagrees, the rubric&apos;s words are usually what needs to
          change. Calibrating doesn&apos;t lock the version.
        </p>
        <AssessorSelect claude={claude} value={assessor} onChange={setAssessor} />
        {assessor === 'claude' && (
          <p className="tabular-nums">
            {content.anchors.length} calls, about {usd(version.estimate.typicalUsd)} (at most{' '}
            {usd(version.estimate.maxUsd)}).
          </p>
        )}
        {!ready ? (
          <NotReady dirty={dirty} />
        ) : content.anchors.length === 0 ? (
          <p className="text-ink-muted">Add anchors on the Design tab to calibrate.</p>
        ) : (
          <div>
            <Button variant="primary" onClick={run} loadingLabel="Calibrating…">
              Calibrate {content.anchors.length} anchors
            </Button>
          </div>
        )}
      </Card>
      {results.length > 0 && (
        <>
          <Card title="Calibration summary" className="flex min-w-0 flex-col gap-2">
            <p className="tabular-nums">
              {results.length} of {content.anchors.length} anchors graded by{' '}
              {results[0]?.assessor === 'claude' ? 'Claude' : 'the fake'}. Exact agreement{' '}
              <span className="font-medium">{report.exact}%</span>, within one level{' '}
              <span className="font-medium">{report.adjacent}%</span> (aim for 90%+), mean gap{' '}
              {report.meanAbsDiff} levels.
              {spent > 0 ? ` Spent ${usd(spent)}.` : ''}
            </p>
            <ul aria-label="By criterion" className="flex list-none flex-col gap-2 p-0">
              {report.criteria.map((criterion) => (
                <li key={criterion.key} className="flex min-w-0 flex-col gap-0.5">
                  <span className="tabular-nums">
                    <span className="font-medium">{criterion.name}</span>: exact {criterion.exact}%,
                    within one {criterion.adjacent}%, bias{' '}
                    {criterion.bias > 0 ? `+${criterion.bias}` : criterion.bias}
                  </span>
                  {criterion.advice !== null && (
                    <span className="text-ink-muted">{criterion.advice}</span>
                  )}
                </li>
              ))}
            </ul>
          </Card>
          <ul aria-label="Anchors graded" className="flex list-none flex-col gap-3 p-0">
            {report.anchors.map((anchor) => {
              const result = results.find(({ anchorKey }) => anchorKey === anchor.anchorKey);
              return (
                <li key={anchor.anchorKey}>
                  <Card className="flex min-w-0 flex-col gap-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-medium">{anchor.title}</span>
                      <Badge tone={anchor.flagged ? 'warning' : 'success'}>
                        {anchor.flagged ? 'Disagrees' : 'Agrees'}
                      </Badge>
                      {result?.fallback != null && (
                        <Badge tone="neutral">
                          Fake used: {FALLBACK_LABELS[result.fallback] ?? result.fallback}
                        </Badge>
                      )}
                      {anchor.gatesTripped.length > 0 && (
                        <Badge tone="danger">Gate: {anchor.gatesTripped.join(', ')}</Badge>
                      )}
                    </div>
                    <p className="tabular-nums">
                      Overall: yours {anchor.expectedOverall}, assessor {anchor.gotOverall}
                    </p>
                    <ul className="flex list-none flex-col gap-0.5 p-0">
                      {anchor.cells.map((cell) => (
                        <li key={cell.criterion} className="tabular-nums">
                          {name(cell.criterion)}: yours {cell.expected}, assessor {cell.got}{' '}
                          {cell.diff !== 0 && (
                            <Badge tone={Math.abs(cell.diff) >= 2 ? 'danger' : 'warning'}>
                              {cell.diff > 0 ? `+${cell.diff}` : cell.diff}
                            </Badge>
                          )}
                          {result?.reasoning[cell.criterion] !== undefined && (
                            <span className="block text-ink-muted wrap-anywhere">
                              {result.reasoning[cell.criterion]}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </Card>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

/* ---- Score work ------------------------------------------------------------ */

function ScoreWork({
  version,
  claude,
  ready,
  dirty,
  scores,
  onScored,
}: {
  version: Version;
  claude: Claude;
  ready: boolean;
  dirty: boolean;
  scores: QualityRubric['scores'];
  onScored: () => Promise<unknown>;
}) {
  const scope = usePrivateApi();
  const toast = useToast();
  const [assessor, setAssessor] = useState<'fake' | 'claude'>('fake');
  const [label, setLabel] = useState('');
  const [text, setText] = useState('');
  const [result, setResult] = useState<QualityRubricScore | null>(null);
  const content = version.content;

  async function score() {
    try {
      const scored = await scope.rpc.quality.scoreRubricSample.mutate({
        versionId: version.id,
        label,
        text,
        assessor,
      });
      setResult(scored);
      toast({
        tone: 'success',
        title: scored.firstScore
          ? `Scored ${scored.overall} / 100. v${version.version} is now locked.`
          : `Scored ${scored.overall} / 100`,
      });
      await onScored();
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4 pt-4">
      <Card className="flex min-w-0 flex-col gap-3">
        <h2 className="font-heading text-xl">Score a piece of work</h2>
        <p className="text-ink-muted">
          The score is saved with this version, and the first one locks it so every score can be
          traced to the exact rubric that produced it. Only the score and your label are kept, not
          the text.
        </p>
        {!ready ? (
          <NotReady dirty={dirty} />
        ) : (
          <>
            <AssessorSelect claude={claude} value={assessor} onChange={setAssessor} />
            <Field label="Label" hint="A short name for what you're scoring, e.g. sample_03.">
              <Input
                value={label}
                maxLength={80}
                onChange={(event) => setLabel(event.target.value)}
              />
            </Field>
            <Field
              label="Work to score"
              hint="Made-up or redacted text only. This goes to an AI provider in the US."
            >
              <Textarea
                rows={6}
                value={text}
                maxLength={20_000}
                onChange={(event) => setText(event.target.value)}
              />
            </Field>
            <div>
              <Button
                variant="primary"
                onClick={score}
                loadingLabel="Scoring…"
                disabled={label.trim() === '' || text.trim() === ''}
              >
                Score this work
              </Button>
            </div>
          </>
        )}
      </Card>
      {result !== null && (
        <Card title="Score" className="flex min-w-0 flex-col gap-2">
          <p className="font-heading text-xl tabular-nums">
            {result.overall} / 100 · {result.pass ? 'Pass' : 'Fail'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Badge>
              {result.assessor === 'claude' ? 'Graded by Claude' : 'Graded by the fake'}
            </Badge>
            {result.fallback !== null && (
              <Badge tone="neutral">
                Fake used: {FALLBACK_LABELS[result.fallback] ?? result.fallback}
              </Badge>
            )}
            {result.gatesTripped.map((gate) => (
              <Badge key={gate} tone="danger">
                Hard gate: {content.gates.find(({ key }) => key === gate)?.label ?? gate}
              </Badge>
            ))}
            {result.injectionSuspected && <Badge tone="danger">Tried to instruct the grader</Badge>}
            {result.modelOverall !== null && (
              <Badge tone="info">Claude&apos;s own read: {result.modelOverall} / 100</Badge>
            )}
          </div>
          <ul aria-label="Levels" className="flex list-none flex-col gap-1 p-0">
            {content.criteria.map((criterion) => (
              <li key={criterion.key} className="flex min-w-0 flex-col">
                <span className="tabular-nums">
                  <span className="font-medium">{criterion.name}</span>: level{' '}
                  {result.levels[criterion.key]} of {criterion.scaleMin}–{criterion.scaleMax}
                </span>
                <span className="text-ink-muted wrap-anywhere">
                  {criterion.levels.find(({ score }) => score === result.levels[criterion.key])
                    ?.descriptor ?? ''}
                </span>
                {result.evidence[criterion.key] !== undefined && (
                  <q className="wrap-anywhere">{result.evidence[criterion.key]}</q>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {scores.length > 0 && (
        <Card className="flex min-w-0 flex-col gap-2">
          <h2 className="font-heading text-xl">Scored with v{version.version}</h2>
          <ul aria-label="Scores" className="flex list-none flex-col gap-1 p-0">
            {scores.map((row) => (
              <li key={row.id} className="tabular-nums">
                {row.label}: {row.overall} / 100 · {row.assessor === 'claude' ? 'Claude' : 'fake'}
                {row.gatesTripped.length > 0 ? ' · gate tripped' : ''}
                {row.fallback !== null ? ` · fake used (${row.fallback})` : ''}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p>
        <TextLink href="/quality/eval">How far to trust the AI judge</TextLink>
      </p>
    </div>
  );
}
