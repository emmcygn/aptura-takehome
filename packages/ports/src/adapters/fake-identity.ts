import { randomUUID } from 'node:crypto';
import type { IdentityPort } from '../identity.js';
import { MemoryFakeStateStore, isRecord, type FakeStateStore } from './fake-state.js';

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
  private readonly store: FakeStateStore;

  constructor(opts: { expertAppUrl: string; store?: FakeStateStore }) {
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.store = opts.store ?? new MemoryFakeStateStore();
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
    if (session.result.status !== 'pending') return session; // keep the first final answer
    const result: IdentityResult =
      outcome.status === 'rejected' && outcome.reason !== undefined
        ? { status: 'rejected', reason: outcome.reason }
        : { status: outcome.status };
    const updated = { ...session, result };
    const recorded = await this.store.replace(providerRef, session, updated);
    return recorded ? updated : this.require(providerRef);
  }

  /** What the fake identity page shows; undefined for an unknown ref. */
  async getSession(providerRef: string): Promise<IdentitySession | undefined> {
    const session = await this.store.get(providerRef);
    if (session === undefined) return undefined;
    if (!isIdentitySession(session)) throw new Error(`corrupt identity session: ${providerRef}`);
    return session;
  }

  private async require(providerRef: string): Promise<IdentitySession> {
    const session = await this.getSession(providerRef);
    if (session === undefined) throw new Error(`unknown identity session: ${providerRef}`);
    return session;
  }
}

function isIdentitySession(value: unknown): value is IdentitySession {
  return (
    isRecord(value) &&
    typeof value.expertId === 'string' &&
    typeof value.returnUrl === 'string' &&
    isRecord(value.result) &&
    typeof value.result.status === 'string'
  );
}
