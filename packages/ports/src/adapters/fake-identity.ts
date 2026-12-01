import { randomUUID } from 'node:crypto';
import type { IdentityPort } from '../identity.js';
import {
  FakeStateUnavailable,
  MemoryFakeStateStore,
  isRecord,
  safeReturnUrl,
  type FakeStateStore,
} from './fake-state.js';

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
    const returnUrl = safeReturnUrl(a.returnUrl, this.expertAppUrl);
    const providerRef = `fake-idv-${randomUUID()}`;
    await this.store.set(providerRef, {
      kind: 'identity',
      expertId: a.expertId,
      returnUrl,
      result: { status: 'pending' },
    });
    return {
      providerRef,
      url: `${this.expertAppUrl}/fake/identity/${providerRef}?return=${encodeURIComponent(returnUrl)}`,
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
    if (recorded) return updated;
    const current = await this.require(providerRef);
    if (current.result.status === 'pending')
      throw new FakeStateUnavailable('identity check is closed');
    return current;
  }

  /** What the fake identity page shows; undefined for an unknown ref. */
  async getSession(providerRef: string): Promise<IdentitySession | undefined> {
    const session = await this.store.get(providerRef);
    if (session === undefined) return undefined;
    if (!isIdentitySession(session)) return undefined;
    try {
      safeReturnUrl(session.returnUrl, this.expertAppUrl);
      return session;
    } catch {
      return undefined;
    }
  }

  private async require(providerRef: string): Promise<IdentitySession> {
    const session = await this.getSession(providerRef);
    if (session === undefined) throw new FakeStateUnavailable('unknown identity session');
    return session;
  }
}

function isIdentitySession(value: unknown): value is IdentitySession {
  return (
    isRecord(value) &&
    (value.kind === undefined || value.kind === 'identity') &&
    typeof value.expertId === 'string' &&
    typeof value.returnUrl === 'string' &&
    isRecord(value.result) &&
    (value.result.status === 'pending' ||
      value.result.status === 'approved' ||
      value.result.status === 'rejected') &&
    (value.result.reason === undefined || typeof value.result.reason === 'string')
  );
}
