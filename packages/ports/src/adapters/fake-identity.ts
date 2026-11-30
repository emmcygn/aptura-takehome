import { randomUUID } from 'node:crypto';
import type { IdentityPort } from '../identity.js';
import { MemoryFakeStateStore, type FakeStateStore } from './fake-state.js';

export type IdentityResult = { status: 'pending' | 'approved' | 'rejected'; reason?: string };

export interface IdentitySession {
  expertId: string;
  returnUrl: string;
  result: IdentityResult;
}

export type IdentityOutcome = { status: 'approved' } | { status: 'rejected'; reason?: string };

/**
 * Identity check without a real provider. `createSession` points at a page the
 * expert app serves (`/fake/identity/:ref`); that page calls `resolve`.
 */
export class FakeIdentity implements IdentityPort {
  private readonly expertAppUrl: string;
  private readonly store: FakeStateStore<IdentitySession>;

  constructor(opts: { expertAppUrl: string; store?: FakeStateStore<IdentitySession> }) {
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.store = opts.store ?? new MemoryFakeStateStore<IdentitySession>();
  }

  async createSession(a: {
    expertId: string;
    returnUrl: string;
  }): Promise<{ providerRef: string; url: string }> {
    const providerRef = `fake-idv-${randomUUID()}`;
    await this.store.set(providerRef, {
      expertId: a.expertId,
      returnUrl: a.returnUrl,
      result: { status: 'pending' },
    });
    return {
      providerRef,
      url: `${this.expertAppUrl}/fake/identity/${providerRef}?return=${encodeURIComponent(a.returnUrl)}`,
    };
  }

  async getResult(providerRef: string): Promise<IdentityResult> {
    const session = await this.require(providerRef);
    return session.result;
  }

  /** Called by the fake identity page when the expert approves or rejects. */
  async resolve(providerRef: string, outcome: IdentityOutcome): Promise<IdentitySession> {
    const session = await this.require(providerRef);
    const result: IdentityResult =
      outcome.status === 'rejected' && outcome.reason !== undefined
        ? { status: 'rejected', reason: outcome.reason }
        : { status: outcome.status };
    const updated = { ...session, result };
    await this.store.set(providerRef, updated);
    return updated;
  }

  private async require(providerRef: string): Promise<IdentitySession> {
    const session = await this.store.get(providerRef);
    if (session === undefined) throw new Error(`unknown identity session: ${providerRef}`);
    return session;
  }
}
