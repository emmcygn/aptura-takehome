import { Card, formatPay } from '@aptura/ui';
import { formatMinutes, stepTitle, type Job } from './application-text';

export function Requirements({ items }: { items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <ul
      aria-label="Requirements"
      className="list-disc pl-4 text-[0.875rem] wrap-anywhere marker:text-brand-grey"
    >
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

/** What the expert agrees to apply for: the description, pay, requirements and steps. */
export function ListingTerms({ job }: { job: Job }) {
  const tags = [...job.skills, ...job.domains];
  return (
    <Card title="About this job">
      <div className="flex min-w-0 flex-col gap-5">
        <p className="text-[1.0625rem] font-medium">{formatPay(job.pay)}</p>
        <p className="whitespace-pre-line wrap-anywhere">{job.description}</p>
        <Requirements items={job.requirements} />
        {tags.length > 0 && (
          <p className="text-[0.8125rem] text-ink-muted wrap-anywhere">
            Skills and topics: {tags.join(', ')}
          </p>
        )}
        <div className="flex flex-col gap-2 border-t border-line pt-5">
          <h3 className="font-medium">Steps ({formatMinutes(job.totalMinutes)} in total)</h3>
          <ol
            aria-label="Steps to apply and join"
            className="flex list-[decimal-leading-zero] flex-col gap-1 pl-7 wrap-anywhere marker:font-mono marker:text-xs marker:text-ink-muted"
          >
            {job.steps.map((step) => (
              <li key={step.id} className="pl-1">
                {stepTitle(step.kind, step.title)} ({formatMinutes(step.minutes)})
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Card>
  );
}
