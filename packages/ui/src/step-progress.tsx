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
  available: { label: 'Ready to start', icon: CircleArrowRight, className: 'text-ink' },
  in_progress: { label: 'In progress', icon: CircleDot, className: 'text-ink' },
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
      <p className="text-[0.8125rem] text-ink-muted">
        {steps.filter(isDone).length} of {steps.length} steps done
      </p>
      {/* Safari ignores lists without bullets unless the role is written out. */}
      <ol
        role="list"
        aria-label={label}
        className="flex flex-col divide-y divide-line-soft border-y border-line-soft"
      >
        {steps.map((step, index) => {
          const { label: stateLabel, icon: Icon, className } = STATES[step.state];
          const isCurrent = step === current;
          return (
            <li
              key={step.id}
              aria-current={isCurrent ? 'step' : undefined}
              className="flex flex-wrap items-center gap-x-4 gap-y-3 py-cell-y"
            >
              {/* Numbered like the "[01]" markers on aptura.ai. The current step is filled in. */}
              <span
                aria-hidden="true"
                className={cn(
                  'flex h-6 w-7 shrink-0 items-center justify-center self-start rounded-md font-mono text-xs tabular-nums',
                  isCurrent ? 'bg-ink text-on-fill' : 'text-ink-muted',
                )}
              >
                {String(index + 1).padStart(2, '0')}
              </span>
              <div className="flex min-w-40 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={cn('font-medium', step.state === 'locked' && 'text-ink-muted')}>
                    {step.title}
                  </span>
                  {step.carriedOver && <Badge tone="info">Carried over</Badge>}
                </div>
                <p className="flex flex-wrap items-center gap-x-1.5 text-[0.8125rem] text-ink-muted">
                  <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />
                  <span className={cn('font-medium', className)}>
                    {step.stateLabel ?? stateLabel}
                  </span>
                  {step.timeEstimate && <span>· {step.timeEstimate}</span>}
                </p>
                {step.description && (
                  <div className="mt-1 text-[0.8125rem] text-ink-muted">{step.description}</div>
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
