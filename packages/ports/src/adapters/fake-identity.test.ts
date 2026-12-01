import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FakeIdentity } from './fake-identity.js';
import { MemoryFakeStateStore } from './fake-state.js';

const make = (): FakeIdentity =>
  new FakeIdentity({ env: { NODE_ENV: 'test' }, expertAppUrl: 'http://localhost:5173' });

describe('FakeIdentity', () => {
  it('creates a session whose url points at the fake identity page', async () => {
    const { providerRef, url } = await make().createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply?x=1&y=2',
    });
    expect(url).toBe(
      `http://localhost:5173/fake/identity/${providerRef}?return=${encodeURIComponent('http://localhost:5173/apply?x=1&y=2')}`,
    );
  });

  it('starts pending and becomes approved on resolve', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    expect(await idv.getResult(providerRef)).toEqual({ status: 'pending' });
    await idv.resolve(providerRef, { status: 'approved' });
    expect(await idv.getResult(providerRef)).toEqual({ status: 'approved' });
  });

  it('records a rejection reason', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    await idv.resolve(providerRef, { status: 'rejected', reason: 'blurry photo' });
    expect(await idv.getResult(providerRef)).toEqual({
      status: 'rejected',
      reason: 'blurry photo',
    });
  });

  it('keeps the first final result', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    await idv.resolve(providerRef, { status: 'rejected', reason: 'first' });
    await idv.resolve(providerRef, { status: 'approved' });
    expect(await idv.getResult(providerRef)).toEqual({ status: 'rejected', reason: 'first' });
  });

  it('keeps exactly one result when two arrive together', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });

    const [a, b] = await Promise.all([
      idv.resolve(providerRef, { status: 'approved' }),
      idv.resolve(providerRef, { status: 'rejected' }),
    ]);

    expect(a.result).toEqual(b.result);
    expect(await idv.getResult(providerRef)).toEqual(a.result);
  });

  it('getSession returns the session, or undefined when there is none', async () => {
    const idv = make();
    const { providerRef } = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });

    expect(await idv.getSession(providerRef)).toMatchObject({ expertId: 'e1' });
    expect(await idv.getSession('nope')).toBeUndefined();
  });

  it('gives each session its own ref and errors on unknown refs', async () => {
    const idv = make();
    const a = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    const b = await idv.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    expect(a.providerRef).not.toBe(b.providerRef);
    await expect(idv.getResult('nope')).rejects.toThrow(/unknown identity session/);
    await expect(idv.resolve('nope', { status: 'approved' })).rejects.toThrow();
  });
});

it.each(['https://other.example/', '//other.example/', '/\\other.example/', 'javascript:alert(1)'])(
  'refuses an unsafe expert return destination %s',
  async (returnUrl) => {
    const idv = new FakeIdentity({
      env: { NODE_ENV: 'test' },
      expertAppUrl: 'http://localhost:5173',
    });
    await expect(
      idv.createSession({ operationId: randomUUID(), expertId: 'e1', returnUrl }),
    ).rejects.toThrow(/return URL/);
  },
);

it('replays concurrent creates, rejects changed input, and fences a lost create reply', async () => {
  const idv = make();
  const input = {
    operationId: 'f383fa77-ac01-4aa3-97ee-fcddc46b52b3',
    expertId: 'e1',
    returnUrl: '/apply',
  };
  const [first, retried] = await Promise.all([idv.createSession(input), idv.createSession(input)]);
  expect(retried).toEqual(first);
  await expect(idv.createSession({ ...input, expertId: 'e2' })).rejects.toMatchObject({
    reason: 'request_id_reused',
  });
  await idv.cleanup(input.operationId);
  await idv.cleanup(input.operationId);
  await expect(idv.createSession(input)).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
  expect(await idv.getSession(first.providerRef)).toBeUndefined();
});

it('tombstones an operation whose create has not arrived yet', async () => {
  const idv = make();
  const operationId = '0c9d659b-f809-4fb4-ac79-8645f4229ba2';
  await idv.cleanup(operationId);
  await expect(
    idv.createSession({ operationId, expertId: 'e1', returnUrl: '/apply' }),
  ).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
});

it('recovers the same session after the create commit reply is lost', async () => {
  const store = new MemoryFakeStateStore();
  const create = store.create.bind(store);
  vi.spyOn(store, 'create').mockImplementationOnce(async (ref, value) => {
    await create(ref, value);
    throw new Error('create reply lost');
  });
  const options = { expertAppUrl: 'http://localhost:5173', store };
  const worker = new FakeIdentity({ ...options, env: { NODE_ENV: 'test' } });
  const input = { operationId: randomUUID(), expertId: 'e1', returnUrl: '/apply' };
  await expect(worker.createSession(input)).rejects.toThrow('create reply lost');
  const replay = new FakeIdentity({ ...options, env: { NODE_ENV: 'test' } });
  await expect(replay.createSession(input)).resolves.toMatchObject({
    providerRef: `fake-idv-${input.operationId}`,
  });
});
