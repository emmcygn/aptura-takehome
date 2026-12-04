import {
  Button,
  Card,
  Field,
  Form,
  Input,
  Select,
  Textarea,
  formatPay,
  type JobPay,
} from '@aptura/ui';
import { useEffect, useId, useMemo, useState } from 'react';

type Unit = 'hour' | 'task' | 'case';
type PayMode = 'none' | 'single' | 'range' | 'up_to';
type Minutes = { cv: number; details: number; identity: number; contract: number };

/** The choice that makes a job evergreen: always open, no project. */
export const TALENT_POOL = 'talent-pool';

export type JobFormValues = {
  title: string;
  description: string;
  /** Null is an evergreen talent-pool job. */
  projectId: string | null;
  requirements: string[];
  skills: string[];
  domains: string[];
  expectedUnits: number | null;
  pay: JobPay | null;
  assessmentIds: string[];
  estimates: Minutes;
};

export type ProjectChoice = { id: string; name: string; status: string; selectable: boolean };
export type QuizChoice = { id: string; title: string; estimatedMinutes: number };
export type ShownStep = {
  position: number;
  kind: string;
  title: string | null;
  estimatedMinutes: number;
  editable: boolean;
  problem: string | null;
};

type State = {
  title: string;
  description: string;
  projectId: string;
  requirements: string;
  skills: string;
  domains: string;
  expectedUnits: string;
  payMode: PayMode;
  unit: Unit | '';
  currency: string;
  min: string;
  max: string;
  quizIds: string[];
  estimates: Record<keyof Minutes, string>;
};

const PAY_KEYS = new Set<keyof State>(['payMode', 'unit', 'currency', 'min', 'max']);

const STEP_LABELS: Record<string, string> = {
  cv: 'Upload CV',
  details: 'Personal details',
  assessment: 'Quiz',
  project_test: 'Project test',
  identity: 'Identity check',
  contract: 'Contract',
};
export const stepLabel = (kind: string) => STEP_LABELS[kind] ?? kind;

const UNITS = [
  { value: 'hour', label: 'Per hour' },
  { value: 'task', label: 'Per task' },
  { value: 'case', label: 'Per case' },
];
const MODES = [
  { value: 'none', label: 'Not listed' },
  { value: 'single', label: 'Single rate' },
  { value: 'range', label: 'Range' },
  { value: 'up_to', label: 'Up to' },
];

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
const tags = (text: string) =>
  text
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);

function stateOf(values: JobFormValues | null): State {
  const pay = values?.pay ?? null;
  const mode: PayMode =
    pay === null
      ? 'none'
      : pay.minMinor === null
        ? 'up_to'
        : pay.minMinor === pay.maxMinor
          ? 'single'
          : 'range';
  return {
    title: values?.title ?? '',
    description: values?.description ?? '',
    projectId: values === null ? '' : (values.projectId ?? TALENT_POOL),
    requirements: values?.requirements.join('\n') ?? '',
    skills: values?.skills.join(', ') ?? '',
    domains: values?.domains.join(', ') ?? '',
    expectedUnits: String(values?.expectedUnits ?? ''),
    payMode: mode,
    unit: pay?.rateUnit ?? '',
    currency: pay?.currency ?? '',
    min: pay?.minMinor === null || pay === null ? '' : String(pay.minMinor),
    max: pay === null ? '' : String(pay.maxMinor),
    quizIds: values?.assessmentIds ?? [],
    estimates: {
      cv: String(values?.estimates.cv ?? 3),
      details: String(values?.estimates.details ?? 5),
      identity: String(values?.estimates.identity ?? 5),
      contract: String(values?.estimates.contract ?? 10),
    },
  };
}

const whole = /^\d{1,10}$/;

/** The pay the fields describe, or what is wrong with them. */
export function payOf(state: State): { pay: JobPay | null } | { error: string } {
  if (state.payMode === 'none') return { pay: null };
  if (state.unit === '') return { error: 'Choose what the pay is for: hour, task or case.' };
  if (!/^[A-Z]{3}$/.test(state.currency)) {
    return { error: 'Enter a three-letter currency code, such as GBP.' };
  }
  if (!whole.test(state.max)) {
    return {
      error: state.payMode === 'up_to' ? 'Enter the most you will pay.' : 'Enter the amount.',
    };
  }
  const max = Number(state.max);
  if (state.payMode === 'up_to') {
    return {
      pay: { currency: state.currency, rateUnit: state.unit, minMinor: null, maxMinor: max },
    };
  }
  if (state.payMode === 'single') {
    return {
      pay: { currency: state.currency, rateUnit: state.unit, minMinor: max, maxMinor: max },
    };
  }
  if (!whole.test(state.min)) return { error: 'Enter the lowest rate.' };
  const min = Number(state.min);
  if (min > max) return { error: 'The lowest rate cannot be more than the highest.' };
  return { pay: { currency: state.currency, rateUnit: state.unit, minMinor: min, maxMinor: max } };
}

function preview(state: State): string {
  const result = payOf(state);
  if ('error' in result) return result.error;
  try {
    return formatPay(result.pay);
  } catch {
    return 'This currency is not supported.';
  }
}

function build(
  state: State,
  fixedQuizIds: readonly string[] | null,
  fallback: Minutes,
): { values: JobFormValues } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (state.title.trim() === '') errors.title = 'Enter a title.';
  else if (state.title.trim().length > 160) errors.title = 'Use 160 characters or fewer.';
  if (state.description.trim() === '') errors.description = 'Enter a description.';
  else if (state.description.trim().length > 10000)
    errors.description = 'Use 10,000 characters or fewer.';
  if (state.projectId === '') errors.projectId = 'Choose a project, or Always open (talent pool).';
  if (lines(state.requirements).length > 20) errors.requirements = 'Use at most 20 requirements.';
  if (lines(state.requirements).some((line) => line.length > 300)) {
    errors.requirements = 'Keep each requirement under 300 characters.';
  }
  if (tags(state.skills).length > 30) errors.skills = 'Use at most 30 skills.';
  if (tags(state.domains).length > 30) errors.domains = 'Use at most 30 domains.';
  const expectedUnits = state.expectedUnits === '' ? null : Number(state.expectedUnits);
  if (
    state.expectedUnits !== '' &&
    (expectedUnits === null ||
      !/^\d{1,4}$/.test(state.expectedUnits) ||
      expectedUnits < 1 ||
      expectedUnits > 2000)
  ) {
    errors.expectedUnits = 'Enter 1 to 2,000 hours.';
  }
  const pay = payOf(state);
  if ('error' in pay) errors.pay = pay.error;
  const minutes = {} as Minutes;
  for (const key of ['cv', 'details', 'identity', 'contract'] as const) {
    const value = Number(state.estimates[key]);
    if (!/^\d{1,3}$/.test(state.estimates[key]) || value < 1 || value > 240) {
      errors[key] = 'Enter 1 to 240 minutes.';
    }
    minutes[key] = Number.isFinite(value) ? value : fallback[key];
  }
  if (Object.keys(errors).length > 0 || 'error' in pay) return { errors };
  return {
    values: {
      title: state.title.trim(),
      description: state.description.trim(),
      projectId: state.projectId === TALENT_POOL ? null : state.projectId,
      requirements: lines(state.requirements),
      skills: tags(state.skills),
      domains: tags(state.domains),
      expectedUnits,
      pay: pay.pay,
      assessmentIds: fixedQuizIds === null ? state.quizIds : [...fixedQuizIds],
      estimates: minutes,
    },
  };
}

export type JobFormProps = {
  /** Null for a new job. */
  initial: JobFormValues | null;
  projects: readonly ProjectChoice[];
  quizzes: readonly QuizChoice[];
  /** Title and problems of quizzes the job already has. */
  chosenQuizzes: ReadonlyMap<string, { title: string; problem: string | null }>;
  /** Present when the steps cannot change. */
  locked: { reason: 'applications' | 'unmanaged'; steps: readonly ShownStep[] } | null;
  submitLabel: string;
  /** Returns an error message to show, or null when it was saved. */
  onSave: (values: JobFormValues) => Promise<string | null>;
  onDirtyChange?: (dirty: boolean) => void;
};

const LOCK_TEXT = {
  applications:
    'Experts have already applied, so the project, the steps, the quizzes and their order can no longer change. The text, pay and step times still can.',
  unmanaged:
    'This job has steps this editor does not manage, so its project, steps and quizzes cannot be changed here. The text, pay and step times still can.',
};

export function JobForm(props: JobFormProps) {
  const { initial, projects, quizzes, chosenQuizzes, locked, submitLabel, onSave, onDirtyChange } =
    props;
  const [state, setState] = useState(() => stateOf(initial));
  const [baseline, setBaseline] = useState(() => JSON.stringify(stateOf(initial)));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  const quizHeading = useId();
  const dirty = JSON.stringify(state) !== baseline;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // Changing a field clears its error, so a filled field doesn't stay red (swarm minor 7).
  const set = <K extends keyof State>(key: K, value: State[K]) => {
    setState((current) => ({ ...current, [key]: value }));
    const cleared =
      key === 'estimates'
        ? Object.keys(value as State['estimates'])
        : [PAY_KEYS.has(key) ? 'pay' : key];
    setErrors((current) =>
      cleared.some((name) => name in current)
        ? Object.fromEntries(Object.entries(current).filter(([name]) => !cleared.includes(name)))
        : current,
    );
  };
  const lockedQuizIds = useMemo(
    () => (locked === null ? null : (initial?.assessmentIds ?? [])),
    [locked, initial],
  );
  const fallback: Minutes = initial?.estimates ?? { cv: 3, details: 5, identity: 5, contract: 10 };

  const quizName = (id: string) =>
    chosenQuizzes.get(id)?.title ?? quizzes.find((quiz) => quiz.id === id)?.title ?? 'Quiz';
  const available = quizzes.filter((quiz) => !state.quizIds.includes(quiz.id));
  const move = (index: number, by: -1 | 1) =>
    setState((current) => {
      const next = [...current.quizIds];
      const target = index + by;
      const [item] = next.splice(index, 1);
      if (item === undefined || target < 0 || target > next.length) return current;
      next.splice(target, 0, item);
      return { ...current, quizIds: next };
    });
  const minutesField = (key: keyof Minutes, label: string) => (
    <Field label={`${label} (minutes)`} error={errors[key]}>
      <Input
        inputMode="numeric"
        value={state.estimates[key]}
        onChange={(event) => set('estimates', { ...state.estimates, [key]: event.target.value })}
      />
    </Field>
  );

  async function submit() {
    setFailure(null);
    const result = build(state, lockedQuizIds, fallback);
    if ('errors' in result) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    const message = await onSave(result.values);
    if (message === null) setBaseline(JSON.stringify(state));
    else setFailure(message);
  }

  return (
    <Form onSubmit={submit} className="flex flex-col gap-6" noValidate>
      <Card>
        <h2 className="font-heading text-xl">Listing</h2>
        <div className="mt-4 flex flex-col gap-4">
          <Field label="Title" required error={errors.title}>
            <Input
              value={state.title}
              maxLength={200}
              onChange={(e) => set('title', e.target.value)}
            />
          </Field>
          <Field label="Description" required error={errors.description}>
            <Textarea
              rows={6}
              value={state.description}
              onChange={(e) => set('description', e.target.value)}
            />
          </Field>
          <Field
            label="Project"
            required
            error={errors.projectId}
            hint={
              locked?.reason === 'applications'
                ? 'The project is fixed because experts have applied.'
                : state.projectId === TALENT_POOL
                  ? 'Always open. Experts apply and get ready, then show up in search and ranking for any project. You cannot staff them from here: invite them to a real project.'
                  : undefined
            }
          >
            <Select
              value={state.projectId}
              placeholder="Choose a project"
              disabled={locked !== null}
              options={[
                {
                  value: TALENT_POOL,
                  label: 'Always open: talent pool (no project)',
                  // A job with a project cannot lose it.
                  disabled: initial?.projectId != null,
                },
                ...projects.map((project) => ({
                  value: project.id,
                  label: `${project.name} (${project.status})`,
                  disabled: !project.selectable && project.id !== initial?.projectId,
                })),
              ]}
              onChange={(e) => set('projectId', e.target.value)}
            />
          </Field>
          <Field
            label="Requirements"
            hint="One per line. Up to 20."
            error={errors.requirements}
            optional
          >
            <Textarea
              rows={4}
              value={state.requirements}
              onChange={(e) => set('requirements', e.target.value)}
            />
          </Field>
          <Field label="Skills" hint="Separate with commas." error={errors.skills} optional>
            <Input value={state.skills} onChange={(e) => set('skills', e.target.value)} />
          </Field>
          <Field label="Domains" hint="Separate with commas." error={errors.domains} optional>
            <Input value={state.domains} onChange={(e) => set('domains', e.target.value)} />
          </Field>
        </div>
      </Card>

      <Card>
        <h2 className="font-heading text-xl">Pay</h2>
        <div className="mt-4 flex flex-col gap-4">
          <Field label="How is pay shown?">
            <Select
              value={state.payMode}
              options={MODES}
              onChange={(e) => {
                const mode = e.target.value as PayMode;
                setState((current) =>
                  mode === 'none'
                    ? { ...current, payMode: mode, unit: '', currency: '', min: '', max: '' }
                    : { ...current, payMode: mode },
                );
              }}
            />
          </Field>
          {state.payMode !== 'none' && (
            <>
              <Field label="Pay is for" required hint="Changing this clears the amounts.">
                <Select
                  value={state.unit}
                  placeholder="Choose hour, task or case"
                  options={UNITS}
                  onChange={(e) =>
                    setState((current) => ({
                      ...current,
                      unit: e.target.value as Unit,
                      min: '',
                      max: '',
                    }))
                  }
                />
              </Field>
              <Field
                label="Currency"
                required
                hint="Three letters, such as GBP. Changing this clears the amounts."
              >
                <Input
                  value={state.currency}
                  maxLength={3}
                  autoCapitalize="characters"
                  onChange={(e) =>
                    setState((current) => ({
                      ...current,
                      currency: e.target.value.toUpperCase().replace(/[^A-Z]/g, ''),
                      min: '',
                      max: '',
                    }))
                  }
                />
              </Field>
              {state.payMode === 'range' && (
                <Field
                  label="Lowest rate, in minor units"
                  hint="For example 5000 means 50.00 in pounds or dollars."
                  required
                >
                  <Input
                    inputMode="numeric"
                    value={state.min}
                    onChange={(e) => set('min', e.target.value.trim())}
                  />
                </Field>
              )}
              <Field
                label={
                  state.payMode === 'range'
                    ? 'Highest rate, in minor units'
                    : state.payMode === 'up_to'
                      ? 'Most you will pay, in minor units'
                      : 'Rate, in minor units'
                }
                hint="For example 5000 means 50.00 in pounds or dollars."
                required
              >
                <Input
                  inputMode="numeric"
                  value={state.max}
                  onChange={(e) => set('max', e.target.value.trim())}
                />
              </Field>
              {errors.pay !== undefined && (
                <p role="alert" className="text-sm font-medium text-danger">
                  {errors.pay}
                </p>
              )}
            </>
          )}
          <Field
            label="Expected hours"
            hint="Used to estimate potential earnings. This is not a promise of work."
            error={errors.expectedUnits}
            optional
          >
            <Input
              inputMode="numeric"
              value={state.expectedUnits}
              onChange={(e) => set('expectedUnits', e.target.value.trim())}
            />
          </Field>
          <p aria-live="polite">
            <span className="text-ink-muted">Experts will see: </span>
            <strong>{state.payMode === 'none' ? formatPay(null) : preview(state)}</strong>
          </p>
          {['task', 'case'].includes(state.unit) && (
            <p className="text-sm text-ink-muted">
              A rate per task or case is not a promise of how much work there will be.
            </p>
          )}
        </div>
      </Card>

      <Card>
        <h2 id={quizHeading} className="font-heading text-xl">
          Steps
        </h2>
        {locked !== null && <p className="mt-2 text-ink-muted">{LOCK_TEXT[locked.reason]}</p>}
        <ol aria-labelledby={quizHeading} className="mt-4 flex flex-col gap-3">
          {locked !== null
            ? locked.steps.map((step) => (
                <li key={step.position} className="flex flex-wrap items-end gap-3">
                  <span className="min-w-40 flex-1">
                    {step.position}. {step.title ?? stepLabel(step.kind)}
                    {step.title !== null && (
                      <span className="text-ink-muted">
                        {' '}
                        ({stepLabel(step.kind)}, {step.estimatedMinutes} min)
                      </span>
                    )}
                    {step.problem !== null && (
                      <span className="block text-sm font-medium text-danger">{step.problem}</span>
                    )}
                  </span>
                  {step.editable &&
                    ['cv', 'details', 'identity', 'contract'].includes(step.kind) &&
                    minutesField(step.kind as keyof Minutes, stepLabel(step.kind))}
                </li>
              ))
            : [
                <li key="cv">{minutesField('cv', 'Upload CV')}</li>,
                <li key="details">{minutesField('details', 'Personal details')}</li>,
                ...state.quizIds.map((id, index) => (
                  <li key={id} className="flex flex-wrap items-center gap-2">
                    <span className="min-w-40 flex-1">
                      Quiz: {quizName(id)}
                      {chosenQuizzes.get(id)?.problem != null && (
                        <span className="block text-sm font-medium text-danger">
                          {chosenQuizzes.get(id)?.problem}
                        </span>
                      )}
                    </span>
                    <Button
                      type="button"
                      variant="secondary"
                      aria-label={`Move ${quizName(id)} up`}
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                    >
                      Up
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      aria-label={`Move ${quizName(id)} down`}
                      disabled={index === state.quizIds.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      Down
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      aria-label={`Remove ${quizName(id)}`}
                      onClick={() =>
                        set(
                          'quizIds',
                          state.quizIds.filter((other) => other !== id),
                        )
                      }
                    >
                      Remove
                    </Button>
                  </li>
                )),
                <li key="identity">{minutesField('identity', 'Identity check')}</li>,
                <li key="contract">{minutesField('contract', 'Contract')}</li>,
              ]}
        </ol>
        {locked === null && (
          <div className="mt-4 flex flex-wrap items-end gap-3">
            <Field
              label="Add a quiz"
              hint={state.quizIds.length >= 10 ? 'A job can have up to 10 quizzes.' : undefined}
            >
              <Select
                value={adding}
                placeholder={available.length === 0 ? 'No more quizzes to add' : 'Choose a quiz'}
                disabled={available.length === 0 || state.quizIds.length >= 10}
                options={available.map((quiz) => ({
                  value: quiz.id,
                  label: `${quiz.title} (${quiz.estimatedMinutes} min)`,
                }))}
                onChange={(e) => setAdding(e.target.value)}
              />
            </Field>
            <Button
              type="button"
              variant="secondary"
              disabled={adding === ''}
              onClick={() => {
                set('quizIds', [...state.quizIds, adding]);
                setAdding('');
              }}
            >
              Add quiz
            </Button>
          </div>
        )}
        <p className="mt-3 text-sm text-ink-muted">
          Quiz times come from each quiz. Upload CV, details, identity and contract are always
          included, in that order.
        </p>
      </Card>

      {failure !== null && (
        <p role="alert" className="font-medium text-danger">
          {failure}
        </p>
      )}
      <div>
        <Button type="submit">{submitLabel}</Button>
      </div>
    </Form>
  );
}
