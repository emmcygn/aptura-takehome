import { describe, expect, it } from 'vitest';
import { FakeIdentity } from './fake-identity.js';

const make = (): FakeIdentity => new FakeIdentity({ expertAppUrl: 'http://localhost:5173' });

describe('FakeIdentity', () => {
  it('creates a session whose url points at the fake identity page', async () => {
    const { providerRef, url } = await make().createSession({
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply?x=1&y=2',
    });
    expect(url).toBe(
      `http://localhost:5173/fake/identity/${providerRef}?return=${encodeURIComponent('http://localhost:5173/apply?x=1&y=2')}`,
    );
  });

  it('starts pending and becomes approved on resolve', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });
    expect(await idv.getResult(providerRef)).toEqual({ status: 'pending' });
    await idv.resolve(providerRef, { status: 'approved' });
    expect(await idv.getResult(providerRef)).toEqual({ status: 'approved' });
  });

  it('records a rejection reason', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });
    await idv.resolve(providerRef, { status: 'rejected', reason: 'blurry photo' });
    expect(await idv.getResult(providerRef)).toEqual({
      status: 'rejected',
      reason: 'blurry photo',
    });
  });

  it('keeps the first final result', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });
    await idv.resolve(providerRef, { status: 'rejected', reason: 'first' });
    await idv.resolve(providerRef, { status: 'approved' });
    expect(await idv.getResult(providerRef)).toEqual({ status: 'rejected', reason: 'first' });
  });

  it('keeps exactly one result when two arrive together', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });

    const [a, b] = await Promise.all([
      idv.resolve(providerRef, { status: 'approved' }),
      idv.resolve(providerRef, { status: 'rejected' }),
    ]);

    expect(a.result).toEqual(b.result);
    expect(await idv.getResult(providerRef)).toEqual(a.result);
  });

  it('getSession returns the session, or undefined when there is none', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });

    expect(await idv.getSession(providerRef)).toMatchObject({ expertId: 'e1' });
    expect(await idv.getSession('nope')).toBeUndefined();
  });

  it('gives each session its own ref and errors on unknown refs', async () => {
    const idv = make();
    const a = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });
    const b = await idv.createSession({ expertId: 'e1', returnUrl: 'http://x' });
    expect(a.providerRef).not.toBe(b.providerRef);
    await expect(idv.getResult('nope')).rejects.toThrow(/unknown identity session/);
    await expect(idv.resolve('nope', { status: 'approved' })).rejects.toThrow();
  });
});
