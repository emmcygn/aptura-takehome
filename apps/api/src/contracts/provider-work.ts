import type { Tx } from '@aptura/db';
import type { OfferActions, RecordEvents } from './agreements.js';

/**
 * Reads the accepted terms that can still be used. Use the real
 * `OfferActions.readCurrentOfferTerms`. It takes no locks, so the caller must
 * already hold the expert's user row `FOR UPDATE`. Contract wording is always
 * built from these terms, and never comes from the reader.
 */
export type ReadOfferTerms = OfferActions['readCurrentOfferTerms'];

/** One accepted offer and its exact terms. */
export type OfferTermsForContract = Awaited<ReturnType<ReadOfferTerms>>[number];

/**
 * Changes other modules make to unfinished identity checks and contracts.
 * Finished proof is never changed.
 *
 * Each method runs in the caller's READ COMMITTED transaction. The caller
 * already holds the expert's user row `FOR UPDATE`, taken before it read any
 * terms or results. It must not yet hold a lock on files, identity checks, or
 * anything after them, except in `eraseProviderWork`.
 */
export interface ProviderWork {
  /**
   * Call after saving a change to the expert's accepted terms. Voids their
   * agreement if it was never sent and its saved terms are now out of date. A
   * sent one is always kept, because the provider may already have its
   * signature. So each accepted offer must save its own exact terms separately.
   *
   * It makes no provider call. Whatever it returns, accepting an offer must
   * still advance every onboarding application.
   *
   * A contract counts as sent once its link and `sent` status are saved
   * together. Without a reader, this changes nothing and returns false.
   *
   * First lock every application in `listOnboarding` and their projects. If
   * this returns true, call `applicationLifecycle.advance` for each of those
   * applications.
   */
  termsChanged(tx: Tx, input: { expertId: string }): Promise<boolean>;

  /**
   * Call when closing an application. Save its closed status first, and only
   * then call this: the current terms come from open applications, so before
   * that they would still include this one's. Throws if it is still open.
   *
   * Cancels unfinished work unless another application needs it. If another
   * application needs the contract, this does the same as `termsChanged`. A
   * sent contract is kept then, with its saved terms.
   *
   * Don't connect this yet. If no other application needs a sent contract, it
   * is still voided and cleaned up, even if the provider already has its
   * signature. Check for a signature first before turning this on.
   *
   * Without a reader, this throws before it changes anything. Let the error
   * undo the whole transaction, including the closed status.
   *
   * Returns whether it cancelled or voided anything. Before saving the closed
   * status, lock every application in `listOnboarding` and their projects. If
   * this returns true, call `applicationLifecycle.advance` for each one that is
   * still in onboarding, because its step may need to open again.
   */
  cancelProviderWork(tx: Tx, input: { expertId: string; applicationId: string }): Promise<boolean>;

  /**
   * Only for `beforeErase`. Ends unfinished work with the cause
   * `expert_erased`, clears every operation's link and private reason, and
   * queues cleanup once for each operation. Finished proof stays.
   *
   * Takes no locks beyond the rows it updates. The caller must already hold, in
   * the documented order, the expert `FOR UPDATE`, and `FOR NO KEY UPDATE` on
   * all of the expert's contracts, identity checks and operations, in ID order
   * within each table. Core updates the contracts and checks again later, so
   * also hold every parent they refer to.
   */
  eraseProviderWork(tx: Tx, input: { expertId: string; recordEvents: RecordEvents }): Promise<void>;
}
