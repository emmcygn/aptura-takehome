import type { Db, Tx, UserRole } from '@aptura/db';
import type { ConsentSource } from './attempts.js';
import type { AgreedTerms } from './staffing.js';

/** Who caused a change. Null is the system. */
export type AgreementActor = { id: string; role: UserRole } | null;

/** Only false during erasure, where an event naming the expert cannot be recorded. */
export type RecordEvents = boolean;

/** What an expert is agreeing to. Copy the terms from the saved source. */
export interface AgreementInput {
  expertId: string;
  source: ConsentSource;
  /** Null for an invitation. An offer's own job can add tests. */
  applicationId: string | null;
  /** Null for an evergreen offer, which needs no project consent. */
  projectId: string | null;
  terms: AgreedTerms;
}

/** Exactly what the expert is shown, and what is saved when they agree. */
export interface Agreement {
  text: string;
  /** The SHA-256 of `text`, in lower-case hex. Send this back when agreeing. */
  agreementHash: string;
  /** Send this back too. Null when there is no project. */
  requirementsRevision: number | null;
  tests: readonly { id: string; title: string }[];
}

/** What the expert was shown, sent back with their answer. */
export type ShownAgreement = Pick<Agreement, 'agreementHash' | 'requirementsRevision'>;

/**
 * One exact time for every expiry check in the transaction. Read it with
 * `readDecisionClock` after taking every lock, including the expert's consents
 * `FOR NO KEY UPDATE`, in ID order. If left out, each method reads its own
 * after locking the consents it uses.
 */
type WithClock = { clock?: string | undefined };

/**
 * Agreements to exact terms, and the project consent that comes from them. The
 * staffing module is the only one that writes consent and agreement text.
 *
 * Every write runs in the caller's READ COMMITTED transaction. The caller
 * already holds the expert `FOR UPDATE`, then the project `FOR SHARE` or
 * stronger, then `applicationLifecycle.lock`, then the offer or invitation.
 */
export interface ProjectAgreements {
  /** Takes no locks. Use one snapshot to show it, or the locks above to rely on it. */
  read(tx: Db | Tx, input: AgreementInput): Promise<Agreement>;

  /**
   * Saves the agreement text and, for a project, a new consent. Returns the
   * consent's ID, or null without a project. Throws, saving nothing, if:
   * - the project is not active, its tests have changed or the start date has passed
   * - the text is not exactly what the expert was shown
   * - another source still has unexpired consent for the project, so its terms
   *   are never silently replaced
   *
   * Otherwise it first ends an older active consent as `expired`. Afterwards,
   * the caller advances the expert's onboarding applications.
   */
  give(
    tx: Tx,
    input: AgreementInput & ShownAgreement & WithClock & { acceptedAt: Date },
  ): Promise<string | null>;

  /**
   * Saves text for an offer accepted before agreement text existed. It holds
   * only the saved terms, because nothing records which tests were shown. Does
   * nothing if the offer already has text. Returns false, saving nothing, if
   * the offer has consent but no text: the text they agreed to is missing, and
   * cannot be rebuilt from the terms. Throws if the offer is not the expert's.
   * The caller holds the accepted offer's lock. Its exact response time is
   * copied in the database, because a JavaScript date would lose microseconds.
   */
  saveEarlierText(
    tx: Tx,
    input: { expertId: string; offerId: string; terms: AgreedTerms },
  ): Promise<boolean>;

  /**
   * Locks the source's active consent and returns its ID, or null if it has
   * none. Saves the expiry of one that is due, so commit even if you then refuse.
   */
  lockActiveConsent(
    tx: Tx,
    input: WithClock & { expertId: string; source: ConsentSource },
  ): Promise<string | null>;

  /**
   * Ends the source's unused consent, for example when its application closes.
   * It becomes `expired` if it is already due, and `cancelled` if not. Used
   * consent stays as it is. Repeating it changes nothing.
   */
  cancelConsentForSource(
    tx: Tx,
    input: WithClock & {
      expertId: string;
      source: ConsentSource;
      cause: 'application_closed' | 'terms_changed' | 'expert_erased';
      actor: AgreementActor;
      recordEvents: RecordEvents;
    },
  ): Promise<void>;
}

/** What other modules can do with offers. */
export interface OfferActions {
  /**
   * Ends an application's unanswered offers, and unused consent from any of its
   * offers. Offers and consent that are already due become `expired`. A draft
   * was never sent, so it is withdrawn without an event. Accepted offers stay
   * as history. Repeating it changes nothing. The caller first takes the same
   * locks as for `ProjectAgreements` writes.
   */
  cancelOffersForApplication(
    tx: Tx,
    input: {
      expertId: string;
      applicationId: string;
      cause: 'application_closed' | 'expert_erased';
      actor: AgreementActor;
      recordEvents: RecordEvents;
    },
  ): Promise<void>;

  /**
   * The accepted terms that still apply, in offer ID order: accepted offers on
   * `onboarding`, `ready` or `staffed` applications. Takes no locks. Before
   * relying on it for a write, hold the expert `FOR UPDATE`.
   */
  readCurrentOfferTerms(
    tx: Db | Tx,
    expertId: string,
  ): Promise<readonly { offerId: string; terms: AgreedTerms }[]>;
}

/**
 * Called when accepting or replacing an offer changes `readCurrentOfferTerms`,
 * in the same transaction and after the new terms are saved. The provider slice
 * uses it to cancel an unsigned contract. The caller already holds the locks
 * above, including every onboarding application, and advances them afterwards.
 */
export type TermsChanged = (
  tx: Tx,
  input: { expertId: string; actor: AgreementActor },
) => Promise<void>;

/** For use until the provider slice is connected, while there is nothing to cancel. */
export const ignoreTermsChanged: TermsChanged = () => Promise.resolve();
