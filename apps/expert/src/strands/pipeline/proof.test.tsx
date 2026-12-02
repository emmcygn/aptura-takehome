// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Activity, Profiler, StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMsaData, renderMsa } from '../../../../api/src/modules/onboarding/msa.js';
import { FakeSign } from '../../fake-providers';
import { ConnectionError, HttpFailure } from '../../problems';
import '../../test/network';
import { ProofSection, type Proof } from './proof';
import { REFRESH_LIMIT_MS } from './use-refresh';

const api = vi.hoisted(() => ({
  myProof: vi.fn(),
  startIdentity: vi.fn(),
  refreshIdentity: vi.fn(),
  startContract: vi.fn(),
  refreshContract: vi.fn(),
  viewContractPdf: vi.fn(),
  getContract: vi.fn(),
}));
const session = vi.hoisted(() => ({ number: 0, accountId: 'account-1' }));
/** `system.providerModes`: practice unless a test says otherwise. */
const modes = vi.hoisted(() => ({ identity: 'practice' as 'practice' | 'test' | 'live' }));

vi.mock('../../router', () => {
  const makeScope = () => ({
    rpc: {
      onboarding: {
        myProof: { query: api.myProof },
        startIdentity: { mutate: api.startIdentity },
        refreshIdentity: { mutate: api.refreshIdentity },
        startContract: { mutate: api.startContract },
        refreshContract: { mutate: api.refreshContract },
      },
      files: { viewContractPdf: { mutate: api.viewContractPdf } },
      fakeProviders: { esign: { get: { query: api.getContract } } },
      system: {
        providerModes: {
          query: async () => ({
            payouts: 'practice',
            identity: modes.identity,
            esign: 'practice',
            sourcing: 'practice',
            sequences: 'practice',
          }),
        },
      },
    },
    query(key: readonly unknown[], read: (rpc: unknown, signal: AbortSignal) => unknown) {
      return queryOptions({
        queryKey: key,
        queryFn: ({ signal }) => read(this.rpc, signal),
      });
    },
  });
  // Each scope stays the same until the session changes, as in the app.
  const scopes = [makeScope(), makeScope()];
  return {
    usePrivateApi: () => scopes[session.number],
    usePrivateAccountId: () => session.accountId,
  };
});

type Identity = Proof['identity'];
type Contract = Proof['contract'];
const base = {
  state: 'none',
  operationId: null,
  expiresAt: null,
  waitingSince: null,
  nextAction: 'none',
  canContinue: false,
} as const;

function proof(identity: Partial<Identity> = {}, contract: Partial<Contract> = {}): Proof {
  return {
    identity: { ...base, ...identity },
    contract: {
      ...base,
      signedContractId: null,
      stopped: null,
      missingDetails: false,
      available: true,
      ...contract,
    },
  };
}

const start = { nextAction: 'start' } as const;
const live = { operationId: 'operation-1', canContinue: true };
const open = { ...live, state: 'open', nextAction: 'continue' } as const;
const waiting = { ...live, state: 'waiting', nextAction: 'check_again' } as const;
const done = { state: 'current' } as const;

const failure = (reason: string, status = 412) =>
  new HttpFailure(new Response(null, { status }), {
    error: {
      message: 'private provider detail',
      code: -32003,
      data: { code: 'PRECONDITION_FAILED', httpStatus: status, reason, requestId: 'req-1' },
    },
  });

function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const openLink = vi.fn();
const LINK = 'http://localhost:5173/fake/link';
/** Start's reply for the same work as `open` and `waiting`. */
const started = { operationId: 'operation-1', url: LINK };
const signed = { state: 'current', signedContractId: 'contract-1' } as const;

/** What the page showed after each change, including anything shown only briefly. */
const frames: string[] = [];

/** Every reply that means access was lost, whatever the request. */
const lost = [
  ['signed_out', 401],
  ['wrong_role', 403],
  ['not_found', 404],
  ['file_not_found', 404],
  ['gone', 410],
  ['expired', 412],
  ['account_blocked', 403],
  ['account_blocked', 412],
  ['session_changed', 409],
] as const;

const actions = [
  ['startIdentity', 'Start identity check', proof(start, signed)],
  ['refreshIdentity', 'Check again', proof(waiting, signed)],
  ['startContract', 'Review and sign', proof(done, start)],
  ['refreshContract', 'Check again', proof(done, waiting)],
  ['viewContractPdf', 'View signed PDF', proof(done, signed)],
] as const;

/** Opens the page, lets its own check finish, and returns the button. */
async function ready(label: string) {
  const found = await screen.findByRole('button', { name: label });
  await waitFor(() => expect(found).not.toHaveAttribute('aria-disabled'));
  await act(async () => {});
  return found;
}

function show(kinds?: readonly ('identity' | 'contract')[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (savedAnswers?: number) => (
    <QueryClientProvider client={client}>
      <Profiler id="proof" onRender={() => frames.push(document.body.textContent)}>
        <ProofSection openLink={openLink} savedAnswers={savedAnswers} kinds={kinds} />
      </Profiler>
    </QueryClientProvider>
  );
  const view = render(page());
  return { ...view, again: (savedAnswers?: number) => view.rerender(page(savedAnswers)) };
}

const card = async (name: string) => within(await screen.findByRole('region', { name }));
const identity = () => card('Identity check');
const contract = () => card('Agreement');
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.resetAllMocks();
  frames.length = 0;
  session.number = 0;
  session.accountId = 'account-1';
  modes.identity = 'practice';
});

describe('identity consent before Stripe (C3)', () => {
  it('shows what Stripe collects and opens nothing until they agree', async () => {
    modes.identity = 'test';
    api.myProof.mockResolvedValue(proof(start));
    api.startIdentity.mockResolvedValue(started);
    show();
    expect(await (await identity()).findByText(/photo ID and a selfie/)).toBeVisible();
    await userEvent.click(await ready('Start identity check'));
    const consent = await card('Before your identity check');
    expect(consent.getByText(/biometric data/)).toBeVisible();
    expect(consent.getByRole('link', { name: /privacy notice/ })).toHaveAttribute(
      'href',
      '/legal/privacy',
    );
    expect(consent.getByText(/Stripe’s test images/)).toBeVisible();

    // Without the tick, nothing starts and nothing opens.
    await userEvent.click(consent.getByRole('button', { name: 'Agree and continue to Stripe' }));
    expect(consent.getByText(/Tick the box to continue/)).toBeVisible();
    expect(api.startIdentity).not.toHaveBeenCalled();
    expect(openLink).not.toHaveBeenCalled();

    await userEvent.click(consent.getByRole('checkbox'));
    await userEvent.click(consent.getByRole('button', { name: 'Agree and continue to Stripe' }));
    await waitFor(() => expect(api.startIdentity).toHaveBeenCalledOnce());
  });

  it('Not now closes the step without starting anything', async () => {
    modes.identity = 'live';
    api.myProof.mockResolvedValue(proof(start));
    show();
    await userEvent.click(await ready('Start identity check'));
    await userEvent.click(
      (await card('Before your identity check')).getByRole('button', { name: 'Not now' }),
    );
    expect(screen.queryByRole('region', { name: 'Before your identity check' })).toBeNull();
    expect(api.startIdentity).not.toHaveBeenCalled();
  });

  it('the practice check collects nothing, so it needs no consent step', async () => {
    api.myProof.mockResolvedValue(proof(start));
    show();
    expect(await (await identity()).findByText(/Demo only/)).toBeVisible();
  });
});

describe('one check at a time', () => {
  it('shows only the identity check on Profile → ID check', async () => {
    api.myProof.mockResolvedValue(proof(start, start));
    show(['identity']);
    await identity();
    expect(screen.getByRole('heading', { name: 'Your identity check', level: 2 })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Agreement' })).toBeNull();
  });

  it('shows only the agreement on Onboarding', async () => {
    api.myProof.mockResolvedValue(proof(start, start));
    show(['contract']);
    await contract();
    expect(screen.getByRole('heading', { name: 'Your agreement', level: 2 })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Identity check' })).toBeNull();
  });

  it('shows nothing on Onboarding when only the identity check has something to do', async () => {
    api.myProof.mockResolvedValue(proof(start, {}));
    const { container } = show(['contract']);
    await waitFor(() => expect(api.myProof).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });
});

describe('identity', () => {
  it('starts once after a double click, and opens the link from the server', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(open));
    const reply = later<typeof started>();
    api.startIdentity.mockReturnValue(reply.promise);
    show();
    await identity();
    const startButton = button('Start identity check');
    fireEvent.click(startButton);
    fireEvent.click(startButton);
    expect(api.startIdentity).toHaveBeenCalledOnce();
    expect(openLink).not.toHaveBeenCalled();
    await act(async () => reply.resolve(started));
    expect(openLink.mock.calls).toEqual([[LINK]]);
  });

  // These name the right work, so only the link is wrong. The last three have no ID.
  it.each([
    { ...started, url: 'javascript:alert(1)' },
    { ...started, url: 'data:text/html,hello' },
    { ...started, url: '/fake/link' },
    { ...started, url: 1 },
    { operationId: started.operationId },
    { url: LINK },
    null,
    undefined,
  ])('never opens a link that is not a web page (%j)', async (reply) => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(open));
    api.startIdentity.mockResolvedValue(reply);
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/can’t open this link/);
    expect(openLink).not.toHaveBeenCalled();
  });

  it('says so when the browser cannot open the link', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(open));
    api.startIdentity.mockResolvedValue(started);
    openLink.mockImplementation(() => {
      throw new Error('blocked');
    });
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/can’t open this link/);
    expect(openLink).toHaveBeenCalledOnce();
  });

  it('after Back, checks for an answer once and offers both actions', async () => {
    api.myProof.mockResolvedValueOnce(proof(open)).mockResolvedValue(proof(waiting));
    api.refreshIdentity.mockResolvedValue({});
    api.startIdentity.mockResolvedValue(started);
    show();
    expect(await screen.findByRole('button', { name: 'Check again' })).toBeVisible();
    await waitFor(() => expect(api.myProof).toHaveBeenCalledTimes(2));
    expect(api.refreshIdentity).toHaveBeenCalledOnce();
    expect(api.startIdentity).not.toHaveBeenCalled();
    await waitFor(() => expect(button('Check again')).not.toHaveAttribute('aria-disabled'));
    await userEvent.click(button('Continue identity check'));
    expect(openLink.mock.calls).toEqual([[LINK]]);
  });

  it('shows the saved result after Check again, says so, and keeps focus', async () => {
    api.myProof
      .mockResolvedValueOnce(proof(waiting))
      .mockResolvedValueOnce(proof(waiting))
      .mockResolvedValue(proof({ ...done, expiresAt: '2028-12-01T00:00:00.000Z' }));
    api.refreshIdentity.mockResolvedValue({});
    show();
    await waitFor(() => expect(api.myProof).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(button('Check again')).not.toHaveAttribute('aria-disabled'));
    await userEvent.click(button('Check again'));
    const result = await screen.findByText(/Your identity check is done/);
    expect(result).toHaveTextContent('2028');
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    await waitFor(() => expect(result).toHaveFocus());
  });

  it('says to contact the team at experts@aptura.example after a failed check, with no action', async () => {
    api.myProof.mockResolvedValue(proof({ state: 'rejected', nextAction: 'wait_for_team' }));
    show();
    const section = await identity();
    expect(section.getByText(/did not pass.*Contact the Aptura team/)).toBeVisible();
    expect(section.queryByRole('button')).toBeNull();
    expect(api.refreshIdentity).not.toHaveBeenCalled();
  });

  it('reads the status again after a lost reply, without opening or starting anything', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(open));
    api.startIdentity.mockRejectedValue(new ConnectionError());
    show();
    await identity();
    await userEvent.click(button('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /We don’t know if our request to open/,
    );
    expect(button('Continue identity check')).toBeVisible();
    expect(api.startIdentity).toHaveBeenCalledOnce();
    expect(openLink).not.toHaveBeenCalled();
  });

  it('stops waiting for a slow reply, and ignores it when it arrives', async () => {
    vi.useFakeTimers();
    try {
      api.myProof.mockResolvedValue(proof(start));
      const reply = later<{ url: string }>();
      api.startIdentity.mockReturnValue(reply.promise);
      show();
      await act(() => vi.advanceTimersByTimeAsync(10));
      fireEvent.click(button('Start identity check'));
      await act(() => vi.advanceTimersByTimeAsync(REFRESH_LIMIT_MS + 10));
      expect(screen.getByRole('alert')).toHaveTextContent(/We don’t know if our request to open/);
      const [, options] = api.startIdentity.mock.calls[0] as [unknown, { signal: AbortSignal }];
      expect(options.signal.aborted).toBe(true);
      reply.resolve({ url: 'http://localhost:5173/late' });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(openLink).not.toHaveBeenCalled();
      expect(button('Start identity check')).not.toHaveAttribute('aria-disabled');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['focus', 'a restored page'] as const)(
    'picks up what another tab did, after %s',
    async (event) => {
      api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(done));
      show();
      await identity();
      const restored = new Event('pageshow');
      Object.defineProperty(restored, 'persisted', { value: true });
      act(() => {
        window.dispatchEvent(event === 'focus' ? new Event('focus') : restored);
      });
      expect(await screen.findByText(/Your identity check is done/)).toBeVisible();
    },
  );
});

describe('private data', () => {
  it.each([401, 403, 404])(
    'is cleared at once after a %s, and Retry reads it again',
    async (status) => {
      api.myProof.mockResolvedValueOnce(
        proof(start, { state: 'current', signedContractId: 'contract-1' }),
      );
      api.startIdentity.mockRejectedValue(failure('account_blocked', status));
      show();
      await contract();
      await userEvent.click(button('Start identity check'));
      expect(await screen.findByRole('alert')).toBeVisible();
      expect(screen.queryByRole('region')).toBeNull();
      expect(screen.queryByRole('button', { name: 'View signed PDF' })).toBeNull();
      expect(document.body).not.toHaveTextContent('private provider detail');
      expect(api.myProof).toHaveBeenCalledOnce();

      const fresh = later<Proof>();
      api.myProof.mockReturnValue(fresh.promise);
      await userEvent.click(button('Try again'));
      expect(screen.queryByRole('region')).toBeNull();
      await act(async () => fresh.resolve(proof(done)));
      expect(await screen.findByText(/Your identity check is done/)).toBeVisible();
    },
  );

  it('is cleared when reading it again is refused', async () => {
    api.myProof
      .mockResolvedValueOnce(proof({}, { state: 'current', signedContractId: 'contract-1' }))
      .mockRejectedValue(failure('wrong_role', 403));
    show();
    await contract();
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('a late reply cannot bring it back or open a link after access is lost', async () => {
    api.myProof.mockResolvedValueOnce(proof(start));
    const reply = later<{ url: string }>();
    api.startIdentity.mockReturnValue(reply.promise);
    show();
    await identity();
    fireEvent.click(button('Start identity check'));
    api.myProof.mockRejectedValue(failure('signed_out', 401));
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(await screen.findByRole('alert')).toBeVisible();
    await act(async () => reply.resolve({ url: 'http://localhost:5173/late' }));
    expect(openLink).not.toHaveBeenCalled();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it.each(['the session', 'the account'] as const)(
    'never crosses over when %s changes during a request',
    async (change) => {
      api.myProof.mockResolvedValueOnce(
        proof(start, { state: 'current', signedContractId: 'contract-1' }),
      );
      const reply = later<{ url: string }>();
      api.startIdentity.mockReturnValue(reply.promise);
      const { again } = show();
      await contract();
      fireEvent.click(button('Start identity check'));

      const next = later<Proof>();
      api.myProof.mockReturnValue(next.promise);
      if (change === 'the session') session.number = 1;
      session.accountId = 'account-2';
      again();
      expect(screen.queryByRole('region')).toBeNull();
      await act(async () => reply.resolve({ url: 'http://localhost:5173/other-account' }));
      expect(openLink).not.toHaveBeenCalled();
      await act(async () => next.resolve(proof({ state: 'rejected' })));
      expect((await identity()).getByText(/did not pass/)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'View signed PDF' })).toBeNull();
    },
  );

  it('a request stops when the page closes, and its reply does nothing', async () => {
    api.myProof.mockResolvedValue(proof(start));
    const reply = later<{ url: string }>();
    api.startIdentity.mockReturnValue(reply.promise);
    const { unmount } = show();
    await identity();
    fireEvent.click(button('Start identity check'));
    unmount();
    await act(async () => reply.resolve({ url: 'http://localhost:5173/late' }));
    expect(openLink).not.toHaveBeenCalled();
  });
});

describe('after a saved offer answer', () => {
  it('reads the status again, once for each answer, without a focus event', async () => {
    api.myProof.mockResolvedValue(proof());
    const { again, container } = show();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    again(0);
    await act(async () => {});
    expect(api.myProof).toHaveBeenCalledOnce();

    api.myProof.mockResolvedValue(proof(start));
    again(1);
    expect(await screen.findByRole('button', { name: 'Start identity check' })).toBeVisible();
    again(1);
    await act(async () => {});
    expect(api.myProof).toHaveBeenCalledTimes(2);

    api.myProof.mockResolvedValue(proof());
    again(2);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(api.myProof).toHaveBeenCalledTimes(3);
  });

  it('a read that had already started doesn’t count', async () => {
    const old = later<Proof>();
    api.myProof.mockReturnValueOnce(old.promise).mockResolvedValue(proof(start));
    const { again } = show();
    again(1);
    expect(await screen.findByRole('button', { name: 'Start identity check' })).toBeVisible();
    await act(async () => old.resolve(proof()));
    expect(button('Start identity check')).toBeVisible();
    expect(api.myProof).toHaveBeenCalledTimes(2);
  });

  it('never brings anything back after access is lost', async () => {
    api.myProof.mockRejectedValueOnce(failure('account_blocked', 403));
    const { again } = show();
    await screen.findByRole('button', { name: 'Try again' });
    again(1);
    await act(async () => {});
    expect(api.myProof).toHaveBeenCalledOnce();
    expect(screen.queryByRole('region')).toBeNull();
  });
});

describe('a refusal around when the app hides the page', () => {
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <ProofSection openLink={openLink} />
    </Activity>
  );

  it.each([
    ['action', 'before'],
    ['action', 'after'],
    ['status read', 'before'],
    ['status read', 'after'],
  ] as const)('still hides everything (%s, %s)', async (request, when) => {
    api.myProof.mockResolvedValueOnce(proof(start, signed)).mockResolvedValue(proof(open, signed));
    const refused = later<never>();
    if (request === 'action') api.startIdentity.mockReturnValue(refused.promise);
    else {
      api.startIdentity.mockResolvedValue(started);
      api.myProof.mockReset();
      api.myProof.mockResolvedValueOnce(proof(start, signed)).mockReturnValueOnce(refused.promise);
      api.myProof.mockResolvedValue(proof(open, signed));
    }
    const view = render(page('visible'));
    fireEvent.click(await ready('Start identity check'));
    await act(async () => {});
    const reads = api.myProof.mock.calls.length;

    if (when === 'before') refused.reject(failure('session_changed', 409));
    view.rerender(page('hidden'));
    if (when === 'after') refused.reject(failure('session_changed', 409));
    await act(async () => {});
    view.rerender(page('visible'));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.queryByRole('region')).toBeNull();
    expect(api.myProof).toHaveBeenCalledTimes(reads);
    expect(api.startIdentity).toHaveBeenCalledOnce();
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each(['the session', 'the account'] as const)(
    'does nothing to a new sign-in after %s changes',
    async (change) => {
      api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(done));
      const refused = later<never>();
      api.startIdentity.mockReturnValue(refused.promise);
      const { again } = show();
      fireEvent.click(await ready('Start identity check'));
      if (change === 'the session') session.number = 1;
      else session.accountId = 'account-2';
      again();
      await act(async () => refused.reject(failure('session_changed', 409)));
      expect(await screen.findByText(/Your identity check is done/)).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );
});

describe('after access is lost', () => {
  const cases = actions.flatMap(([call, label, view]) =>
    lost.map(([reason, status]) => ({ call, label, view, reason, status })),
  );

  it.each(cases)(
    '$call refused with $status $reason hides everything at once and stops',
    async ({ call, label, view, reason, status }) => {
      api.myProof.mockResolvedValue(view);
      api[call].mockResolvedValue(started);
      show();
      const action = await ready(label);
      const reads = api.myProof.mock.calls.length;
      const reply = later<unknown>();
      api[call].mockReturnValue(reply.promise);
      fireEvent.click(action);
      const calls = api[call].mock.calls.length;
      frames.length = 0;
      await act(async () => reply.reject(failure(reason, status)));
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.filter((text) => text.includes('Identity check'))).toEqual([]);
      expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
      expect(api.myProof).toHaveBeenCalledTimes(reads);
      expect(api[call]).toHaveBeenCalledTimes(calls);
      expect(openLink).not.toHaveBeenCalled();
    },
  );

  it.each(cases)(
    'a status read refused with $status $reason after $call opens nothing',
    async ({ call, label, view, reason, status }) => {
      api.myProof.mockResolvedValue(view);
      api[call].mockResolvedValue(started);
      show();
      const action = await ready(label);
      const reads = api.myProof.mock.calls.length;
      const read = later<Proof>();
      api.myProof.mockReturnValue(read.promise);
      fireEvent.click(action);
      await act(async () => {});
      expect(api.myProof).toHaveBeenCalledTimes(reads + 1);
      expect(openLink).not.toHaveBeenCalled();
      frames.length = 0;
      await act(async () => read.reject(failure(reason, status)));
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.filter((text) => text.includes('Identity check'))).toEqual([]);
      expect(api.myProof).toHaveBeenCalledTimes(reads + 1);
      expect(openLink).not.toHaveBeenCalled();
    },
  );

  it('does not check the agreement when the identity check is refused', async () => {
    api.myProof.mockResolvedValue(proof(waiting, waiting));
    api.refreshIdentity.mockRejectedValue(failure('account_blocked', 403));
    show();
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
    expect(api.refreshContract).not.toHaveBeenCalled();
  });
});

describe('when the browser is signed in to another account', () => {
  const changed = () => failure('account_changed', 409);
  const MESSAGE = /signed in to a different account\. Reload the page/;
  const requests = actions.filter(([call]) => call !== 'viewContractPdf');

  /** Everything private has gone, and nothing can be sent again from here. */
  async function expectStopped() {
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.filter((text) => text.includes('Identity check'))).toEqual([]);
    expect(screen.queryByRole('button')).toBeNull();
    const sent = () => Object.values(api).map((call) => call.mock.calls.length);
    const before = sent();
    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(restored);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(sent()).toEqual(before);
    expect(openLink).not.toHaveBeenCalled();
  }

  it.each(requests)(
    '%s and its status read say whose account this is',
    async (call, label, view) => {
      api.myProof.mockResolvedValue(view);
      api[call].mockResolvedValue(started);
      show();
      fireEvent.click(await ready(label));
      await act(async () => {});
      for (const sent of [...api[call].mock.calls, ...api.myProof.mock.calls]) {
        expect(sent[0]).toEqual({ expectedExpertId: 'account-1' });
      }
      expect(api[call]).toHaveBeenCalled();
    },
  );

  it.each(requests)('%s stops and clears everything at once', async (call, label, view) => {
    api.myProof.mockResolvedValue(view);
    api[call].mockResolvedValue(started);
    show();
    const action = await ready(label);
    const reply = later<unknown>();
    api[call].mockReturnValue(reply.promise);
    fireEvent.click(action);
    frames.length = 0;
    await act(async () => reply.reject(changed()));
    await expectStopped();
    expect(document.body).not.toHaveTextContent(/don’t know if/);
  });

  it.each(actions)('the status read after %s stops and clears too', async (call, label, view) => {
    api.myProof.mockResolvedValue(view);
    api[call].mockResolvedValue(started);
    show();
    const action = await ready(label);
    const read = later<Proof>();
    api.myProof.mockReturnValue(read.promise);
    fireEvent.click(action);
    await act(async () => {});
    frames.length = 0;
    await act(async () => read.reject(changed()));
    await expectStopped();
  });

  it('the first read shows nothing private, and isn’t tried again', async () => {
    api.myProof.mockImplementation(() => Promise.reject(changed()));
    show();
    expect(await screen.findByRole('alert')).toBeVisible();
    await expectStopped();
    expect(api.myProof).toHaveBeenCalledOnce();
  });

  it.each([
    ['a lost reply', () => new ConnectionError(), true],
    ['try_again', () => failure('try_again', 409), true],
    ['a known refusal', () => failure('step_locked'), false],
  ])('after %s, only an unclear action stays unclear', async (_name, error, isUnclear) => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockImplementation(() => {
      frames.length = 0;
      return Promise.reject(changed());
    });
    api.startIdentity.mockImplementation(() => Promise.reject(error()));
    show();
    fireEvent.click(await ready('Start identity check'));
    await act(async () => {});
    await expectStopped();
    const unclear = /don’t know if an earlier request worked/;
    if (isUnclear) expect(screen.getByRole('alert')).toHaveTextContent(unclear);
    else expect(screen.getByRole('alert')).not.toHaveTextContent(unclear);
  });

  it('an earlier unclear action stays unclear after a later read finds the change', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValueOnce(proof(start));
    api.startIdentity.mockRejectedValue(new ConnectionError());
    show();
    fireEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/don’t know if our request/);
    api.myProof.mockRejectedValue(changed());
    frames.length = 0;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await expectStopped();
    expect(screen.getByRole('alert')).toHaveTextContent(/don’t know if an earlier request worked/);
  });

  it('a refused repeat says nothing about the first, unclear attempt', async () => {
    api.myProof.mockResolvedValue(proof(start));
    api.startIdentity
      .mockRejectedValueOnce(new ConnectionError())
      .mockImplementation(() => Promise.reject(changed()));
    show();
    fireEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/don’t know if our request/);
    const repeat = await ready('Start identity check');
    frames.length = 0;
    await act(async () => {
      fireEvent.click(repeat);
      // The click itself still draws the old page. Only what follows its reply counts.
      await Promise.resolve();
      frames.length = 0;
    });
    expect(api.startIdentity).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(screen.getByRole('alert')).toHaveTextContent(/don’t know if an earlier request worked/);
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('an action is unclear if another read finds the change before its reply', async () => {
    api.myProof.mockResolvedValueOnce(proof(start));
    const reply = later<typeof started>();
    api.startIdentity.mockReturnValue(reply.promise);
    show();
    fireEvent.click(await ready('Start identity check'));
    api.myProof.mockRejectedValue(changed());
    frames.length = 0;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await expectStopped();
    expect(screen.getByRole('alert')).toHaveTextContent(/don’t know if an earlier request worked/);
    await act(async () => reply.resolve(started));
    expect(openLink).not.toHaveBeenCalled();
  });

  it('a later success makes an earlier unclear attempt clear', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof(open));
    api.startIdentity.mockRejectedValueOnce(new ConnectionError()).mockResolvedValue(started);
    show();
    fireEvent.click(await ready('Start identity check'));
    fireEvent.click(await ready('Continue identity check'));
    await waitFor(() => expect(openLink).toHaveBeenCalledOnce());
    api.myProof.mockRejectedValue(changed());
    await act(async () => void window.dispatchEvent(new Event('focus')));
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/don’t know if/);
  });

  // This page asks for account 1. The fake server only looks at the cookie when
  // each held request is finally sent, as the real browser and server do.
  it.each(requests)(
    '%s is held, and the cookie changes before it is sent',
    async (call, label, view) => {
      let cookie = 'account-1';
      const acted: string[] = [];
      const server = (name: string, reply: unknown) => (input?: { expectedExpertId?: string }) => {
        if (input?.expectedExpertId !== cookie) return Promise.reject(changed());
        acted.push(`${name}:${cookie}`);
        return Promise.resolve(reply);
      };
      api.myProof.mockImplementation(server('myProof', view));
      api[call].mockImplementation(server(call, started));
      show();
      const action = await ready(label);
      const send = later<void>();
      api[call].mockImplementation(async (input: { expectedExpertId?: string }) => {
        await send.promise;
        return server(call, started)(input);
      });
      const calls = api[call].mock.calls.length;
      acted.length = 0;
      fireEvent.click(action);
      cookie = 'account-2';
      frames.length = 0;
      await act(async () => send.resolve());
      await expectStopped();
      expect(acted).toEqual([]);
      expect(api[call]).toHaveBeenCalledTimes(calls + 1);
    },
  );

  it.each(['the session', 'the account'] as const)(
    'a late reply for the old page can’t affect the new one after %s changes',
    async (change) => {
      api.myProof.mockResolvedValueOnce(proof(start, signed));
      const reply = later<unknown>();
      api.startIdentity.mockReturnValue(reply.promise);
      const { again } = show();
      fireEvent.click(await ready('Start identity check'));
      api.myProof.mockResolvedValue(proof({ state: 'rejected', nextAction: 'wait_for_team' }));
      // The same account can sign in again, so a new scope alone must be enough.
      if (change === 'the session') session.number = 1;
      else session.accountId = 'account-2';
      again();
      expect((await identity()).getByText(/did not pass/)).toBeVisible();
      await act(async () => reply.reject(changed()));
      expect((await identity()).getByText(/did not pass/)).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(api.startIdentity.mock.calls.map(([input]) => input as unknown)).toEqual([
        { expectedExpertId: 'account-1' },
      ]);
      expect(api.myProof.mock.lastCall?.[0]).toEqual({ expectedExpertId: session.accountId });
    },
  );

  it('never swaps in a new account when a read is tried again', async () => {
    api.myProof.mockRejectedValueOnce(new ConnectionError());
    const { again } = show();
    await act(async () => {});
    api.myProof.mockResolvedValue(proof(done));
    session.accountId = 'account-2';
    again();
    expect(await screen.findByText(/Your identity check is done/)).toBeVisible();
    // Longer than the wait before a read is tried again.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(api.myProof.mock.calls.map(([input]) => input as unknown)).toEqual([
      { expectedExpertId: 'account-1' },
      { expectedExpertId: 'account-2' },
    ]);
  });

  it('two tabs each ask for their own account', async () => {
    api.myProof.mockImplementation((input?: { expectedExpertId?: string }) =>
      input?.expectedExpertId === 'account-2'
        ? Promise.resolve(proof(done))
        : Promise.reject(changed()),
    );
    const oldTab = show();
    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGE);
    session.accountId = 'account-2';
    const newTab = show();
    const inNewTab = within(newTab.container);
    expect(await inNewTab.findByText(/Your identity check is done/)).toBeVisible();
    expect(within(oldTab.container).getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(inNewTab.queryByRole('alert')).toBeNull();
  });
});

describe('the fresh status', () => {
  it.each([
    ['starting', { state: 'starting', nextAction: 'start' }],
    ['finished', done],
    ['rejected', { state: 'rejected', nextAction: 'wait_for_team' }],
    ['not startable', { ...open, nextAction: 'check_again', canContinue: false }],
    ['gone', start],
  ] as const)('never opens a link when its item is now %s', async (_name, view) => {
    for (const kind of ['identity', 'contract'] as const) {
      const isIdentity = kind === 'identity';
      const call = isIdentity ? 'startIdentity' : 'startContract';
      api.myProof.mockReset();
      api.myProof
        .mockResolvedValueOnce(isIdentity ? proof(start) : proof(done, start))
        // The other item is live, but that doesn't count.
        .mockResolvedValue(isIdentity ? proof(view, open) : proof(open, view));
      api[call].mockResolvedValue(started);
      const { unmount } = show();
      await userEvent.click(await ready(isIdentity ? 'Start identity check' : 'Review and sign'));
      expect(await screen.findByRole('alert')).toHaveTextContent(/has changed/);
      expect(openLink).not.toHaveBeenCalled();
      unmount();
    }
  });

  it.each(['identity', 'contract'] as const)(
    'opens the %s only for the work that Start returned',
    async (kind) => {
      const isIdentity = kind === 'identity';
      const call = isIdentity ? 'startIdentity' : 'startContract';
      const label = isIdentity ? 'Start identity check' : 'Review and sign';
      const before = isIdentity ? proof(start) : proof(done, start);
      const reply = later<typeof started>();
      api.myProof.mockResolvedValueOnce(before);
      api[call].mockReturnValue(reply.promise);
      const first = show();
      fireEvent.click(await ready(label));
      // Another tab ends this work and starts new work before the status is read.
      // The other item has the first one's ID, but that doesn't count.
      const replaced = { ...open, operationId: 'operation-2' };
      api.myProof.mockResolvedValue(isIdentity ? proof(replaced, open) : proof(open, replaced));
      await act(async () => reply.resolve(started));
      expect(await screen.findByRole('alert')).toHaveTextContent(/has changed/);
      expect(openLink).not.toHaveBeenCalled();
      expect(api[call]).toHaveBeenCalledOnce();
      first.unmount();

      // Work without an ID never matches either.
      const unnamed = { ...open, operationId: null };
      api.myProof.mockResolvedValueOnce(before);
      api.myProof.mockResolvedValue(isIdentity ? proof(unnamed) : proof(done, unnamed));
      api[call].mockResolvedValue({ ...started, operationId: null });
      const second = show();
      await userEvent.click(await ready(label));
      expect(await screen.findByRole('alert')).toBeVisible();
      expect(openLink).not.toHaveBeenCalled();
      second.unmount();

      api.myProof.mockResolvedValueOnce(before);
      api.myProof.mockResolvedValue(isIdentity ? proof(open) : proof(done, open));
      api[call].mockResolvedValue(started);
      show();
      await userEvent.click(await ready(label));
      expect(openLink.mock.calls).toEqual([[LINK]]);
    },
  );

  it('never opens an agreement if signing has been turned off', async () => {
    api.myProof
      .mockResolvedValueOnce(proof(done, start))
      .mockResolvedValue(proof(done, { ...open, available: false }));
    api.startContract.mockResolvedValue(started);
    show();
    await userEvent.click(await ready('Review and sign'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/has changed/);
    expect(openLink).not.toHaveBeenCalled();
  });

  it('never opens a PDF that is not the current one', async () => {
    api.myProof
      .mockResolvedValueOnce(proof(done, signed))
      .mockResolvedValue(proof(done, { ...signed, signedContractId: 'contract-2' }));
    api.viewContractPdf.mockResolvedValue(started);
    show();
    await userEvent.click(await ready('View signed PDF'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/has changed/);
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each([
    ['a 503', () => Promise.reject(failure('provider_unavailable', 503))],
    ['no connection', () => Promise.reject(new ConnectionError())],
    ['a reply that is not a status', () => Promise.resolve({})],
  ])('opens nothing if reading it fails with %s, and says only that', async (_name, read) => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockImplementation(read);
    api.startIdentity.mockResolvedValue(started);
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t get the latest status/);
    expect(document.body).not.toHaveTextContent(/don’t know if/);
    expect(openLink).not.toHaveBeenCalled();
    expect(button('Start identity check')).not.toHaveAttribute('aria-disabled');
  });

  it('decides whether to check the agreement after the identity check', async () => {
    api.myProof
      .mockResolvedValueOnce(proof(waiting, waiting))
      .mockResolvedValue(proof(done, signed));
    api.refreshIdentity.mockResolvedValue({});
    show();
    await ready('View signed PDF');
    expect(api.refreshIdentity).toHaveBeenCalledOnce();
    expect(api.refreshContract).not.toHaveBeenCalled();
  });

  it.each(['the check', 'the read after it'])(
    'is not checked any further after %s fails',
    async (stage) => {
      api.myProof.mockResolvedValueOnce(proof(waiting, waiting));
      if (stage === 'the check') {
        api.myProof.mockResolvedValue(proof(waiting, waiting));
        api.refreshIdentity.mockRejectedValue(failure('rate_limited', 429));
      } else {
        api.myProof.mockRejectedValue(new ConnectionError());
        api.refreshIdentity.mockResolvedValue({});
      }
      show();
      expect(await screen.findByRole('alert')).toBeVisible();
      await act(async () => {});
      expect(api.refreshIdentity).toHaveBeenCalledOnce();
      expect(api.refreshContract).not.toHaveBeenCalled();
    },
  );

  it('is never replaced by an older read that arrives late', async () => {
    api.myProof.mockResolvedValueOnce(proof(start));
    show();
    const action = await ready('Start identity check');
    const older = later<Proof>();
    api.myProof.mockReturnValueOnce(older.promise).mockResolvedValue(proof(done));
    act(() => void window.dispatchEvent(new Event('focus')));
    api.startIdentity.mockResolvedValue(started);
    await userEvent.click(action);
    expect(await screen.findByText(/Your identity check is done/)).toBeVisible();
    await act(async () => older.resolve(proof(open)));
    expect(screen.getByText(/Your identity check is done/)).toBeVisible();
    expect(openLink).not.toHaveBeenCalled();
    expect(api.refreshIdentity).not.toHaveBeenCalled();
  });

  it.each(['a new session', 'a new account', 'closing the page'])(
    'opens nothing if it arrives after %s',
    async (change) => {
      api.myProof.mockResolvedValueOnce(proof(start, signed));
      api.startIdentity.mockResolvedValue(started);
      const { again, unmount } = show();
      const action = await ready('Start identity check');
      const read = later<Proof>();
      api.myProof.mockReturnValueOnce(read.promise).mockReturnValue(later<Proof>().promise);
      fireEvent.click(action);
      await act(async () => {});
      // The same account can sign in again, so the scope alone must be enough.
      if (change === 'a new session') session.number = 1;
      if (change === 'a new account') session.accountId = 'account-2';
      if (change === 'closing the page') unmount();
      else again();
      await act(async () => read.resolve(proof(open, signed)));
      expect(openLink).not.toHaveBeenCalled();
      expect(screen.queryByRole('region')).toBeNull();
    },
  );
});

describe('the time limit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    return () => void vi.useRealTimers();
  });
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('covers an action and its status read together', async () => {
    api.myProof.mockResolvedValueOnce(proof(start));
    const reply = later<{ url: string }>();
    const read = later<Proof>();
    api.startIdentity.mockReturnValue(reply.promise);
    show();
    await wait(10);
    api.myProof.mockReturnValue(read.promise);
    fireEvent.click(button('Start identity check'));
    await wait(REFRESH_LIMIT_MS - 1_000);
    await act(async () => reply.resolve(started));
    await wait(1_010);
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn’t get the latest status/);
    expect(document.body).not.toHaveTextContent(/don’t know if/);
    expect(button('Start identity check')).not.toHaveAttribute('aria-disabled');
    await act(async () => read.resolve(proof(open)));
    expect(openLink).not.toHaveBeenCalled();
    // That read ran out of time, so this one starts again with its own limit.
    expect(api.myProof).toHaveBeenCalledTimes(3);
  });

  it.each(actions)(
    'after %s times out, frees the buttons and reads the status separately',
    async (call, label, view) => {
      api.myProof.mockResolvedValue(view);
      api[call].mockResolvedValue(started);
      show();
      await wait(10);
      const reads = api.myProof.mock.calls.length;
      const reply = later<unknown>();
      const read = later<Proof>();
      api[call].mockReturnValue(reply.promise);
      fireEvent.click(button(label));
      const calls = api[call].mock.calls.length;
      api.myProof.mockReturnValue(read.promise);
      await wait(REFRESH_LIMIT_MS - 20);
      expect(api.myProof).toHaveBeenCalledTimes(reads);
      await wait(30);
      const warning = call === 'viewContractPdf' ? /can’t open the PDF/ : /don’t know if/;
      expect(screen.getByRole('alert')).toHaveTextContent(warning);
      expect(button(label)).not.toHaveAttribute('aria-disabled');
      expect(api.myProof).toHaveBeenCalledTimes(reads + 1);

      // The late reply can't open anything, or start another read.
      await act(async () => reply.resolve(started));
      expect(api.myProof).toHaveBeenCalledTimes(reads + 1);

      // Only the new status is shown. Nothing else is sent, and the warning stays.
      await act(async () => read.resolve(proof(waiting, waiting)));
      expect(screen.getAllByRole('button', { name: 'Check again' })).toHaveLength(2);
      expect(screen.getByRole('alert')).toHaveTextContent(warning);
      expect(api[call]).toHaveBeenCalledTimes(calls);
      expect(openLink).not.toHaveBeenCalled();
    },
  );

  it('gives the separate read its own limit, and keeps the warning', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockReturnValue(later<Proof>().promise);
    api.startIdentity.mockReturnValue(later().promise);
    show();
    await wait(10);
    fireEvent.click(button('Start identity check'));
    await wait(REFRESH_LIMIT_MS + 10);
    const [, options] = api.myProof.mock.lastCall as [unknown, { signal: AbortSignal }];
    await wait(REFRESH_LIMIT_MS - 100);
    expect(options.signal.aborted).toBe(false);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    await wait(200);
    expect(options.signal.aborted).toBe(true);
    const alerts = screen.getAllByRole('alert').map((alert) => alert.textContent);
    expect(alerts).toEqual([
      expect.stringMatching(/couldn’t get the latest status/),
      expect.stringMatching(/don’t know if/),
    ]);
    expect(api.myProof).toHaveBeenCalledTimes(2);
  });

  it('clears everything if the separate read is refused', async () => {
    api.myProof.mockResolvedValueOnce(proof(start, signed));
    api.startIdentity.mockReturnValue(later().promise);
    show();
    await wait(10);
    api.myProof.mockRejectedValue(failure('account_blocked', 403));
    fireEvent.click(button('Start identity check'));
    await wait(REFRESH_LIMIT_MS + 10);
    expect(screen.queryByRole('region')).toBeNull();
    expect(button('Try again')).toBeVisible();
  });

  it('lets a repeat run during the separate read, and uses only its own status', async () => {
    api.myProof.mockResolvedValueOnce(proof(start));
    api.startIdentity.mockReturnValueOnce(later().promise).mockResolvedValue(started);
    show();
    await wait(10);
    const separate = later<Proof>();
    api.myProof.mockReturnValueOnce(separate.promise).mockResolvedValue(proof(open));
    fireEvent.click(button('Start identity check'));
    await wait(REFRESH_LIMIT_MS + 10);
    fireEvent.click(button('Start identity check'));
    await wait(10);
    expect(openLink.mock.calls).toEqual([[LINK]]);
    await act(async () => separate.resolve(proof({ ...open, operationId: 'operation-0' })));
    expect(openLink).toHaveBeenCalledOnce();
    expect(api.startIdentity).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('covers the first load and Retry, and ignores late replies', async () => {
    const [first, second] = [later<Proof>(), later<Proof>()];
    api.myProof.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    show();
    for (const late of [first, second]) {
      await wait(REFRESH_LIMIT_MS + 10);
      const calls = api.myProof.mock.calls as [unknown, { signal: AbortSignal }][];
      expect(calls.at(-1)?.[1].signal.aborted).toBe(true);
      await act(async () => late.resolve(proof(start, signed)));
      expect(screen.queryByRole('region')).toBeNull();
      api.myProof.mockResolvedValue(proof(done));
      fireEvent.click(button('Try again'));
    }
    await wait(10);
    expect(screen.getByText(/Your identity check is done/)).toBeVisible();
  });

  it.each(['focus', 'a restored page'])('covers the read after %s', async (event) => {
    const comeBack = () => {
      const restored = new Event('pageshow');
      Object.defineProperty(restored, 'persisted', { value: true });
      window.dispatchEvent(event === 'focus' ? new Event('focus') : restored);
    };
    api.myProof.mockResolvedValueOnce(proof(start));
    show();
    await wait(10);
    const slow = later<Proof>();
    api.myProof.mockReturnValueOnce(slow.promise).mockResolvedValue(proof(done));
    act(comeBack);
    await wait(REFRESH_LIMIT_MS + 10);
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn’t get the latest status/);
    await act(async () => slow.resolve(proof(waiting)));
    expect(api.refreshIdentity).not.toHaveBeenCalled();
    act(comeBack);
    await wait(10);
    expect(screen.getByText(/Your identity check is done/)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('covers the automatic check, and then stops', async () => {
    api.myProof.mockResolvedValue(proof(waiting, waiting));
    api.refreshIdentity.mockReturnValue(later().promise);
    show();
    await wait(10);
    expect(api.refreshIdentity).toHaveBeenCalledOnce();
    await wait(REFRESH_LIMIT_MS + 10);
    for (const again of screen.getAllByRole('button', { name: 'Check again' })) {
      expect(again).not.toHaveAttribute('aria-disabled');
    }
    expect(api.refreshContract).not.toHaveBeenCalled();
  });
});

describe('the agreement', () => {
  it.each([
    ['refused text', { state: 'rejected', stopped: 'text_refused' }, /can’t prepare/],
    ['a decline', { state: 'rejected', stopped: 'declined' }, /You declined/],
  ] as const)(
    'says to contact the team at experts@aptura.example after %s, with no action',
    async (_name, view, text) => {
      api.myProof.mockResolvedValue(proof({}, { ...view, nextAction: 'wait_for_team' }));
      show();
      const section = await contract();
      expect(section.getByText(text)).toHaveTextContent('Contact the Aptura team');
      expect(section.queryByRole('button')).toBeNull();
    },
  );

  it('asks for missing details instead of offering to start', async () => {
    api.myProof.mockResolvedValue(proof({}, { ...start, missingDetails: true }));
    show();
    const section = await contract();
    expect(section.getByText(/legal name and country/)).toBeVisible();
    expect(section.getByRole('link', { name: 'Complete your details' })).toHaveAttribute(
      'href',
      '/profile',
    );
    expect(section.queryByRole('button')).toBeNull();
  });

  it.each([start, { state: 'starting', nextAction: 'start' } as const])(
    'offers nothing for an unsent agreement while signing is off (%j)',
    async (view) => {
      api.myProof.mockResolvedValue(proof({}, { ...view, available: false }));
      show();
      const section = await contract();
      expect(section.getByText(/Signing isn’t available yet/)).toBeVisible();
      expect(section.queryByRole('button')).toBeNull();
      expect(api.refreshContract).not.toHaveBeenCalled();
    },
  );

  it.each([open, waiting])(
    'still checks a sent agreement for an answer while signing is off (%j)',
    async (view) => {
      api.myProof.mockResolvedValue(proof({}, { ...view, available: false }));
      api.refreshContract.mockResolvedValue({});
      show();
      const section = await contract();
      expect(section.getByText(/Signing isn’t available.*already answered/)).toBeVisible();
      await waitFor(() => expect(api.refreshContract).toHaveBeenCalledOnce());
      const again = section.getByRole('button', { name: 'Check again' });
      await waitFor(() => expect(again).not.toHaveAttribute('aria-disabled'));
      expect(section.queryByRole('button', { name: 'Continue to agreement' })).toBeNull();
      await userEvent.click(again);
      await waitFor(() => expect(api.refreshContract).toHaveBeenCalledTimes(2));
      expect(api.startContract).not.toHaveBeenCalled();
    },
  );

  it('starts, and explains a refusal without any server details', async () => {
    api.myProof.mockResolvedValue(proof(done, start));
    api.startContract.mockRejectedValue(failure('agreement_text_refused'));
    show();
    await contract();
    await userEvent.click(button('Review and sign'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Contact the Aptura team/);
    expect(document.body).not.toHaveTextContent('private provider detail');
  });

  it('opens the signed PDF through its checked route', async () => {
    api.myProof.mockResolvedValue(proof(done, { ...done, signedContractId: 'contract-1' }));
    api.viewContractPdf.mockResolvedValue({ url: 'http://localhost:9000/signed.pdf' });
    show();
    await contract();
    await userEvent.click(button('View signed PDF'));
    expect(api.viewContractPdf.mock.calls[0]?.[0]).toEqual({ contractId: 'contract-1' });
    expect(openLink.mock.calls).toEqual([['http://localhost:9000/signed.pdf']]);
  });
});

describe('text and buttons', () => {
  const states = ['none', 'starting', 'open', 'waiting', 'rejected', 'current', 'expired'] as const;
  const nextActions = ['start', 'continue', 'check_again', 'wait_for_team', 'none'] as const;
  const flags = [true, false];
  const views = (state: (typeof states)[number]) =>
    nextActions.flatMap((nextAction) =>
      flags.map((canContinue) => ({ state, nextAction, canContinue })),
    );

  /** The only matching replies that let someone open this item. */
  const openable = ({ state, nextAction, canContinue }: ReturnType<typeof views>[number]) =>
    (state === 'open' && nextAction === 'continue' && canContinue) ||
    (state === 'waiting' && nextAction === 'check_again' && canContinue) ||
    (['starting', 'none', 'expired'].includes(state) && nextAction === 'start' && !canContinue);

  async function expectMatch(
    section: ReturnType<typeof within>,
    view: ReturnType<typeof views>[number],
    { canOpen, details }: { canOpen: boolean; details: boolean },
  ) {
    const has = (name: RegExp) => section.queryByRole('button', { name }) !== null;
    const isLive = view.state === 'open' || view.state === 'waiting';
    const isNew = view.state === 'none' || view.state === 'expired';
    const note = JSON.stringify({ ...view, canOpen, details });
    expect(has(/^Continue/), note).toBe(canOpen && !isNew);
    expect(has(/^(Start|Review)/), note).toBe(canOpen && isNew);
    expect(has(/^Check again/), note).toBe(isLive);
    expect(section.queryByRole('link') !== null, note).toBe(details);
    const text = section.getByRole('status').textContent;
    expect(/continue/i.test(text), note).toBe(canOpen && !isNew);
    expect(/Your turn|Start a new/.test(text), note).toBe(canOpen && isNew);
    expect(/check again/i.test(text), note).toBe(isLive);
    expect(/Add your legal name/.test(text), note).toBe(details);
    if (!canOpen && !isLive && !details && view.state !== 'current' && view.state !== 'rejected') {
      expect(text, note).toMatch(/nothing you can do here right now|Signing isn’t available/);
    }
  }

  it.each(states)('always match for an identity check that is %s', async (state) => {
    api.refreshIdentity.mockResolvedValue({});
    for (const view of views(state)) {
      api.myProof.mockResolvedValue(proof(view, signed));
      const { unmount } = show();
      await ready('View signed PDF');
      await expectMatch(await identity(), view, { canOpen: openable(view), details: false });
      unmount();
    }
  });

  it.each(states.flatMap((state) => flags.map((available) => ({ state, available }))))(
    'always match for an agreement ($state, available: $available)',
    async ({ state, available }) => {
      api.refreshContract.mockResolvedValue({});
      for (const missingDetails of flags) {
        for (const view of views(state)) {
          api.myProof.mockResolvedValue(proof(done, { ...view, available, missingDetails }));
          const { unmount } = show();
          const section = await contract();
          await act(async () => {});
          const canStart = openable(view) && available;
          const details = canStart && missingDetails && (state === 'none' || state === 'expired');
          await expectMatch(section, view, { canOpen: canStart && !details, details });
          unmount();
        }
      }
    },
  );

  it.each([
    ['a failed identity check', proof({ state: 'rejected', nextAction: 'wait_for_team' })],
    ['no open application', proof(done)],
    ['signing off', proof(done, { available: false })],
  ])('say there is nothing to do for a locked agreement, with %s', async (_name, view) => {
    api.myProof.mockResolvedValue(view);
    show();
    const section = await contract();
    expect(section.getByText('There’s nothing you can do here right now.')).toBeVisible();
    expect(section.queryByRole('button')).toBeNull();
  });

  it('never open a link if the fresh status does not match itself', async () => {
    api.myProof
      .mockResolvedValueOnce(proof(start))
      .mockResolvedValue(proof({ ...open, nextAction: 'none' }));
    api.startIdentity.mockResolvedValue(started);
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/has changed/);
    expect(openLink).not.toHaveBeenCalled();
  });

  it('say someone declined only when that is known', async () => {
    api.myProof.mockResolvedValue(
      proof(done, { state: 'rejected', nextAction: 'wait_for_team', stopped: null }),
    );
    show();
    const section = await contract();
    expect(section.getByRole('status')).toHaveTextContent(/Contact the Aptura team/);
    expect(section.getByRole('status')).not.toHaveTextContent(/declined/);
  });

  it('name the time zone', async () => {
    api.myProof.mockResolvedValue(proof({ ...done, expiresAt: '2028-12-01T00:00:00.000Z' }));
    show();
    expect((await identity()).getByRole('status')).toHaveTextContent(/2028.* \d{2}:\d{2} \S+\.$/);
  });

  it.each([
    ['agreement_text_refused', 412, /can’t prepare your agreement/],
    ['rate_limited', 429, /Too many attempts/],
    ['signing_unavailable', 412, /Signing isn’t available/],
    ['step_done', 412, /already completed/],
    ['step_locked', 412, /can’t start this right now/],
    ['steps_unfinished', 412, /legal name and country/],
    ['template_missing', 412, /isn’t ready yet/],
    // Start can save its work before any of these. The last two are known
    // reasons, but not with these statuses.
    ['try_again', 409, /don’t know if/],
    ['stale_state', 409, /don’t know if/],
    ['already_exists', 409, /don’t know if/],
    ['invalid_input', 400, /don’t know if/],
    ['something_new', 412, /don’t know if/],
    ['step_done', 409, /don’t know if/],
    ['rate_limited', 412, /don’t know if/],
  ])('explain %s (%i) without promising another try', async (reason, status, text) => {
    api.myProof.mockResolvedValue(proof(done, start));
    api.startContract.mockRejectedValue(failure(reason, status));
    show();
    await userEvent.click(await ready('Review and sign'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent(/try again|private/i);
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each([
    ['provider_unavailable', 503],
    ['try_again', 409],
    ['stale_state', 409],
  ])('say the result of %s (%i) is unknown, then show the new status', async (reason, status) => {
    api.myProof
      .mockResolvedValueOnce(proof(start))
      .mockResolvedValue(proof({ state: 'starting', nextAction: 'start' }));
    api.startIdentity.mockRejectedValue(failure(reason, status));
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /don’t know if .*open your identity check worked/,
    );
    expect(button('Continue identity check')).toBeVisible();
    expect(openLink).not.toHaveBeenCalled();
  });

  it('keep an uncertain message through automatic checks and the other item’s actions', async () => {
    const warning = /don’t know if .*open your identity check worked/;
    api.myProof.mockResolvedValueOnce(proof(start, signed)).mockResolvedValue(proof(open, signed));
    api.startIdentity.mockRejectedValue(new ConnectionError());
    api.refreshIdentity.mockResolvedValue({});
    api.viewContractPdf.mockResolvedValue({ url: LINK });
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(warning);

    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(api.refreshIdentity).toHaveBeenCalledOnce());
    await ready('Check again');
    expect(screen.getByRole('alert')).toHaveTextContent(warning);

    await userEvent.click(button('View signed PDF'));
    expect(openLink).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent(warning);

    // Only their own next action on this item replaces it.
    await userEvent.click(button('Check again'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it.each([
    ['current', /Your identity check is done/],
    ['rejected', /did not pass/],
  ] as const)('clear an old warning once an automatic check finds %s', async (state, text) => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValueOnce(proof(open));
    api.startIdentity.mockRejectedValue(new ConnectionError());
    api.refreshIdentity.mockResolvedValue({});
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/don’t know if/);

    api.myProof.mockResolvedValueOnce(proof(open)).mockResolvedValue(proof({ state }));
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(await screen.findByText(text)).toBeVisible();
    expect(api.refreshIdentity).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keep a warning about the PDF or the other item when one item is done', async () => {
    api.myProof.mockResolvedValue(proof(start, signed));
    api.viewContractPdf.mockRejectedValue(new ConnectionError());
    api.startIdentity.mockRejectedValue(new ConnectionError());
    show();
    await userEvent.click(await ready('View signed PDF'));
    await userEvent.click(await ready('Start identity check'));
    const reads = api.myProof.mock.calls.length;
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(api.myProof).toHaveBeenCalledTimes(reads + 1));
    await act(async () => {});
    expect((await contract()).getByRole('alert')).toHaveTextContent(/can’t open the PDF/);
    expect((await identity()).getByRole('alert')).toHaveTextContent(/don’t know if/);
  });

  it('still show a problem when there is nothing else to show', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockResolvedValue(proof());
    api.startIdentity.mockRejectedValue(failure('step_locked'));
    show();
    await userEvent.click(await ready('Start identity check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/can’t start this right now/);
  });

  it('still show that the status could not be read when there was nothing to show', async () => {
    api.myProof.mockResolvedValueOnce(proof()).mockRejectedValue(failure('down', 503));
    const { container } = show();
    await waitFor(() => expect(api.myProof).toHaveBeenCalledOnce());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t get the latest status/);
  });

  it('say that both the result and the latest status are unknown', async () => {
    api.myProof.mockResolvedValueOnce(proof(start)).mockRejectedValue(new ConnectionError());
    api.startIdentity.mockRejectedValue(failure('provider_unavailable', 503));
    show();
    await userEvent.click(await ready('Start identity check'));
    const alerts = (await screen.findAllByRole('alert')).map((alert) => alert.textContent);
    expect(alerts).toEqual([
      expect.stringMatching(/couldn’t get the latest status/),
      expect.stringMatching(/don’t know if .*open your identity check worked/),
    ]);
  });
});

it('stops when the app hides the page, then reads the status again when it shows it', async () => {
  // The app's shell hides the page this way while it checks the session.
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <ProofSection openLink={openLink} />
    </Activity>
  );
  api.myProof.mockResolvedValue(proof(start));
  const reply = later<{ url: string }>();
  api.startIdentity.mockReturnValue(reply.promise);
  const view = render(page('visible'));
  fireEvent.click(await ready('Start identity check'));
  view.rerender(page('hidden'));
  const [, options] = api.startIdentity.mock.calls[0] as [unknown, { signal: AbortSignal }];
  expect(options.signal.aborted).toBe(true);
  api.myProof.mockResolvedValue(proof({ state: 'starting', nextAction: 'start' }));
  await act(async () => reply.resolve(started));
  expect(api.myProof).toHaveBeenCalledOnce();

  view.rerender(page('visible'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/don’t know if our request to open/);
  expect(await screen.findByRole('button', { name: 'Continue identity check' })).toBeVisible();
  expect(api.startIdentity).toHaveBeenCalledOnce();
  expect(openLink).not.toHaveBeenCalled();

  api.myProof.mockRejectedValue(failure('account_blocked', 403));
  view.rerender(page('hidden'));
  view.rerender(page('visible'));
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
  expect(screen.queryByRole('region')).toBeNull();
});

it('says a Start worked, but was not opened, if the page is hidden during its status read', async () => {
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <ProofSection openLink={openLink} />
    </Activity>
  );
  api.myProof.mockResolvedValueOnce(proof(start)).mockReturnValueOnce(later<Proof>().promise);
  api.startIdentity.mockResolvedValue(started);
  const view = render(page('visible'));
  fireEvent.click(await ready('Start identity check'));
  await waitFor(() => expect(api.myProof).toHaveBeenCalledTimes(2));
  api.myProof.mockResolvedValue(proof({ ...open, state: 'starting', nextAction: 'start' }));
  view.rerender(page('hidden'));
  view.rerender(page('visible'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/worked, but we didn’t open/);
  expect(document.body).not.toHaveTextContent(/don’t know if/);
  expect(openLink).not.toHaveBeenCalled();
});

it.each([
  ['a lost connection', () => new ConnectionError(), 2],
  ['a 500', () => failure('internal_error', 500), 2],
  ['a 503', () => failure('database_unavailable', 503), 1],
  ['a 429', () => failure('rate_limited', 429), 1],
  ['a refusal', () => failure('account_blocked', 403), 1],
])('reads the status again once after %s, if that is safe', async (_name, error, reads) => {
  api.myProof.mockImplementation(() => Promise.reject(error()));
  show();
  expect(
    await screen.findByRole('button', { name: 'Try again' }, { timeout: 3_000 }),
  ).toBeVisible();
  expect(api.myProof).toHaveBeenCalledTimes(reads);
});

it('starts clean each time it opens, even when React runs its effects twice', async () => {
  api.myProof.mockResolvedValue(proof(waiting, signed));
  api.refreshIdentity.mockResolvedValue({});
  const page = (
    <StrictMode>
      <ProofSection openLink={openLink} />
    </StrictMode>
  );
  const first = render(page);
  await identity();
  first.unmount();
  // Nothing from the first visit is kept, so nothing private shows before a new read.
  const read = later<Proof>();
  api.myProof.mockReturnValue(read.promise);
  render(page);
  expect(screen.queryByRole('region')).toBeNull();
  await act(async () => read.resolve(proof(waiting)));
  await waitFor(() => expect(button('Check again')).not.toHaveAttribute('aria-disabled'));
  api.refreshIdentity.mockClear();
  await userEvent.click(button('Check again'));
  await waitFor(() => expect(api.refreshIdentity).toHaveBeenCalledOnce());
});

it('shows nothing when there is nothing to do or show', async () => {
  api.myProof.mockResolvedValue(proof());
  const { container } = show();
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

it('offers to try again when the status cannot be read', async () => {
  api.myProof.mockRejectedValueOnce(failure('down', 503)).mockResolvedValue(proof(start));
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect((await identity()).getByRole('button', { name: 'Start identity check' })).toBeVisible();
});

// This doesn't check the PDF itself.
it('the real signing page shows exactly the agreement text that the API makes', async () => {
  const { contractText, html } = renderMsa(
    buildMsaData({
      body: '\r\n# Terms\r\n\r\n  Two  spaces & <b>tags</b> &amp; {{legal_name}}.\r\n\r\n\r\n{{pay_terms}}\r\n',
      effectiveDate: '2026-12-02',
      legalName: 'Zoë <i>O’Neil</i> & Co',
      country: 'GB',
      email: 'zoe@example.test',
      offerTerms: (['EUR', 'INR'] as const).map((currency, index) => ({
        offerId: `00000000-0000-4000-8000-00000000000${index}`,
        terms: {
          rateMinor: 4_500,
          currency,
          rateUnit: 'task',
          hoursPerWeek: null,
          startsOn: null,
        },
      })),
    }),
  );
  expect(contractText).toMatch(
    / {2}Two {2}spaces & <b>tags<\/b> &amp; Zoë <i>O’Neil<\/i> & Co\.\n\n\n/,
  );
  expect(contractText).toContain('€45 per task (EUR)');
  expect(contractText).toContain('₹45 per task (INR)');
  api.getContract.mockResolvedValue({
    status: 'sent',
    html,
    canSign: true,
    signerName: 'Zoë <i>O’Neil</i> & Co',
    returnUrl: 'http://localhost:5173/onboarding',
  });
  render(<FakeSign params={{ ref: 'fake-env-597027fb-1a18-463e-af15-76bfda53137d' }} />);
  const details = await screen.findByRole('region', { name: 'Placeholder agreement (demo)' });
  expect(details.querySelector('p')?.textContent).toBe(contractText);
  expect(details.querySelector('b, i')).toBeNull();
});
