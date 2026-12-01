// Type-only on purpose: no domain code in browser bundles.
import type { StepState } from '@aptura/domain';
import {
  CircleArrowRight,
  CircleCheck,
  CircleDot,
  CircleMinus,
  CircleX,
  Lock,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from './badge.js';
import { cn } from './cn.js';

export type ProgressStep = {
  id: string;
  title: string;
  state: StepState;
  /** The result came from an earlier application. */
  carriedOver?: boolean;
  /** Replaces the state's default words, such as "Signed" for a contract. */
  stateLabel?: string;
  description?: ReactNode;
  /** Such as "About 15 min". */
  timeEstimate?: string;
  action?: ReactNode;
};

// Each state has its own words and icon shape, so colour is never the only cue.
const STATES: Record<StepState, { label: string; icon: LucideIcon; className: string }> = {
  locked: { label: 'Locked', icon: Lock, className: 'text-ink-muted' },
  available: { label: 'Ready to start', icon: CircleArrowRight, className: 'text-info' },
  in_progress: { label: 'In progress', icon: CircleDot, className: 'text-info' },
  passed: { label: 'Passed', icon: CircleCheck, className: 'text-accent' },
  failed: { label: 'Not passed', icon: CircleX, className: 'text-danger' },
  waived: { label: 'Waived', icon: CircleMinus, className: 'text-ink-muted' },
};

const isDone = (step: ProgressStep): boolean => step.state === 'passed' || step.state === 'waived';

export type StepProgressProps = {
  /** What the steps are for. Read out by screen readers. */
  label: string;
  steps: readonly ProgressStep[];
};

/** A list of steps. The first one that is neither done nor locked is marked as the current step. */
export function StepProgress({ label, steps }: StepProgressProps) {
  const current = steps.find((step) => !isDone(step) && step.state !== 'locked');

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-ink-muted">
        {steps.filter(isDone).length} of {steps.length} steps done
      </p>
      {/* Safari ignores lists without bullets unless the role is written out. */}
      <ol role="list" aria-label={label} className="flex flex-col gap-2">
        {steps.map((step) => {
          const { label: stateLabel, icon: Icon, className } = STATES[step.state];
          return (
            <li
              key={step.id}
              aria-current={step === current ? 'step' : undefined}
              className={cn(
                'flex flex-wrap items-center gap-3 rounded-md border border-line px-cell-x py-cell-y',
                step === current && 'border-control',
                step.state === 'locked' && 'bg-subtle',
              )}
            >
              <Icon aria-hidden="true" className={cn('size-5 shrink-0 self-start', className)} />
              <div className="flex min-w-40 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium">{step.title}</span>
                  {step.carriedOver && <Badge tone="info">Carried over</Badge>}
                </div>
                <p className="text-sm text-ink-muted">
                  <span className={cn('font-medium', className)}>
                    {step.stateLabel ?? stateLabel}
                  </span>
                  {step.timeEstimate && ` · ${step.timeEstimate}`}
                </p>
                {step.description && (
                  <div className="text-sm text-ink-muted">{step.description}</div>
                )}
              </div>
              {step.action}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
