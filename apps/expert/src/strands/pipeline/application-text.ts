import { formatDateTime } from '@aptura/ui';
import { describeProblem } from '../../problems';
import type { usePrivateApi } from '../../router';

type Rpc = ReturnType<typeof usePrivateApi>['rpc'];
export type Job = Awaited<ReturnType<Rpc['jobs']['get']['query']>>;
export type Application = Awaited<ReturnType<Rpc['applications']['get']['query']>>;
export type NextAction = Application['next'];
type StepKind = Application['steps'][number]['kind'];

export const jobKey = (jobId: string) => ['pipeline', 'job', jobId] as const;
export const applicationKey = (id: string) => ['pipeline', 'application', id] as const;
export const applicationsKey = ['pipeline', 'applications'] as const;

const stepNames: Record<StepKind, string> = {
  cv: 'CV',
  details: 'Personal details',
  assessment: 'Assessment',
  project_test: 'Project test',
  identity: 'Identity check',
  contract: 'Agreement',
};

export const stepTitle = (kind: StepKind, title: string | null) => title ?? stepNames[kind];

export function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `About ${minutes} min`;
  return rest === 0 ? `About ${hours} hr` : `About ${hours} hr ${rest} min`;
}

/** A time in the viewer's own time zone, always naming the zone. */
export function localTime(instant: string): string {
  try {
    return formatDateTime(instant, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  } catch {
    return 'a later time';
  }
}

/**
 * Who acts next, in words. Every next action is listed, with no default, so a new one is a
 * type error here until it is written. `quizAvailable` is false when the quiz cannot be opened.
 */
export function nextText(next: NextAction, quizAvailable: boolean): string {
  if (
    !quizAvailable &&
    (next.code === 'take_test' || next.code === 'continue_test' || next.code === 'retry_test')
  ) {
    return 'The assessment is not available yet.';
  }
  switch (next.code) {
    case 'wait_to_retry':
      return `You can try this assessment again after ${localTime(next.retryAt)}.`;
    case 'finish_other_test':
      return 'Finish the assessment you already started for another application first. Then you can open this one.';
    case 'more_tries':
      return 'Our team has to give you more tries before you can take this assessment again.';
    case 'account_on_hold':
      return 'Your account is on hold. Our team has to make it active again before you can start or continue this assessment.';
    case 'add_cv':
      return 'Your turn: upload your CV.';
    case 'add_details':
      return 'Your turn: complete your personal details.';
    case 'submit':
      return 'Your turn: check the job, then submit your application.';
    case 'take_test':
      return 'Your turn: take the assessment.';
    case 'continue_test':
      return 'Your turn: finish the assessment you started.';
    case 'retry_test':
      return 'You did not pass this assessment. Open it to see if you can try again.';
    case 'view_onboarding':
      return 'Your turn: open Onboarding to see what to do next.';
    case 'updating':
      return 'We are updating your application. You do not need to do anything.';
    case 'marking':
      return 'We are marking your assessment. You do not need to do anything.';
    case 'mark_test':
      return 'Our team is marking your assessment. You do not need to do anything.';
    case 'review':
      return 'Our team is reviewing your application. You do not need to do anything.';
    case 'send_offer':
      return 'You passed. Our team will send you an offer next.';
    case 'assign':
      // Also shown after ops removes someone from a project, so it promises nothing (swarm minor 2).
      return 'You are ready for project work. Our team will contact you when a project fits.';
    case 'staffed':
      return 'You are on a project. There is nothing else to do here.';
    case 'declined':
      return 'This application is closed. There is nothing else to do here.';
    case 'withdrawn':
      return 'You withdrew this application. This is final for this job.';
  }
}

const messages: Readonly<Partial<Record<string, string>>> = {
  account_blocked:
    'Your account cannot apply right now. experts@aptura.example is a demo placeholder and is not monitored.',
  already_applied: 'You have already applied to this job.',
  application_closed: 'This assessment is not open for your application.',
  application_cv_busy: 'Your CV is being updated. Wait a moment, then try again.',
  details_changed:
    'Your details or CV have changed, so nothing was submitted. Check both above, then submit again if they are right.',
  details_incomplete: 'Complete your personal details, then submit.',
  job_changed: 'This job has changed. Review the new details, then submit again.',
  job_closed: 'This job is closed to new applications.',
  job_paused: 'This job is paused. You can apply if it opens again.',
  result_pending: 'Your result for this assessment is not ready yet.',
  stale_state: 'This has changed. Check the latest details and try again.',
  step_done: 'You have already finished this step.',
  step_locked: 'Finish the steps before this one first.',
  steps_unfinished: 'Add your CV and complete your details, then submit.',
  test_unavailable: 'This assessment is unavailable right now. Please try again later.',
};

export function problemText(error: unknown): string {
  const { reason, message } = describeProblem(error);
  return messages[reason ?? ''] ?? message;
}

/** Shown before the Apply action when the expert's account is paused. */
export const PAUSED_ACCOUNT_TEXT =
  "Your account is paused. You can apply, but you can't start the quiz until the Aptura team makes your account active again.";

/** True when the server says this record is gone or is not this expert's to see. */
export function isGone(error: unknown): boolean {
  const { status, unavailable } = describeProblem(error);
  return unavailable || status === 401 || status === 403;
}
