import type { Application, ApplicationStatus, Tx } from '@aptura/db';

/** An application row the caller has already locked with `lock`, then read. */
export type LockedApplication = Pick<Application, 'id' | 'expertId' | 'status'>;

/**
 * A change another module makes to an application, as part of its own
 * transaction. Each one checks the current status, and fails with
 * `stale_state` if the application has moved on. Changes with no event of
 * their own are covered by the caller's event, such as `offer.sent`.
 */
export type LifecycleChange =
  | { kind: 'offer_sent' }
  | { kind: 'offer_accepted' }
  | { kind: 'offer_declined' }
  | { kind: 'staffed'; opsId: string; assignmentId: string }
  /** Null when the system ended the assignment, such as during erasure. */
  | { kind: 'unstaffed'; opsId: string | null; assignmentId: string };

/**
 * How other modules move an application. The applications module is the only
 * one that writes application statuses, steps and their events.
 *
 * Every method runs in the caller's READ COMMITTED transaction. First lock all
 * the users it needs, in ID order, with the expert `FOR UPDATE`. Then lock any
 * project or job that needs a stronger lock than `lock` takes. Then call
 * `lock` once, with every application it will change.
 */
export interface ApplicationLifecycle {
  /** Locks the applications, their steps and the rows those depend on. */
  lock(tx: Tx, expertId: string, applicationIds: readonly string[]): Promise<void>;

  /** Doesn't open the next steps. Call `advance` after `offer_accepted`. */
  change(tx: Tx, application: LockedApplication, change: LifecycleChange): Promise<void>;

  /**
   * Opens the next step, updates steps from the current records and saved
   * attempts, and makes the status changes the system makes by itself.
   * Repeating it changes nothing. To let an application become ready, hold its
   * project `FOR SHARE` or stronger. The expert's user row can be held
   * `FOR NO KEY UPDATE` for this method alone, as the reconcile job does. Pass
   * one `clock` (from `readDecisionClock`, read after the locks) to use the
   * same time as the caller's other expiry checks.
   */
  advance(
    tx: Tx,
    input: { expertId: string; applicationId: string; clock?: string },
  ): Promise<ApplicationStatus>;

  /**
   * The expert's applications in onboarding, in ID order. New identity,
   * contract, consent or test records can move these. Takes no locks.
   */
  listOnboarding(
    tx: Tx,
    expertId: string,
  ): Promise<readonly { id: string; projectId: string | null }[]>;
}
