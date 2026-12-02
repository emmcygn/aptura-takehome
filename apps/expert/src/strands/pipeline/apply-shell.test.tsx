// @vitest-environment jsdom
import { createBrowserHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, type Reply } from '../../test/network';
import { hasUncertain } from './details-form';

/**
 * These tests use the real app shell, router and session. They check that typed details and
 * a chosen CV file survive a session recheck, and that leaving the page asks first.
 */

const applicationId = '5d1a8f49-76b6-4ac5-9d59-3f3d4f8a1b01';
const jobId = '0c64fd0b-2d5e-4a16-8d2e-9b6a4d0f2c11';

const job = {
  id: jobId,
  title: 'Clinical reviewer',
  description: 'Review clinical notes.',
  requirements: ['Registered clinician'],
  skills: ['Triage'],
  domains: [],
  pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 9500, maxMinor: 12000 },
  revision: 3,
  steps: [
    { id: 's1', kind: 'cv', title: null, minutes: 5 },
    { id: 's2', kind: 'details', title: null, minutes: 5 },
  ],
  totalMinutes: 10,
  apply: { mode: 'continue', applicationId },
};

const draft = {
  id: applicationId,
  jobId,
  jobTitle: job.title,
  status: 'draft',
  createdAt: '2026-12-01T10:00:00.000000Z',
  submittedAt: null,
  steps: [
    { id: 's1', kind: 'cv', title: null, state: 'available', carriedOver: false },
    { id: 's2', kind: 'details', title: null, state: 'locked', carriedOver: false },
  ],
  next: { owner: 'expert', code: 'add_cv', stepId: null },
  declineReason: null,
  submittedCv: null,
  canWithdraw: true,
};

const emptyDetails = {
  details: {
    legalName: null,
    phone: null,
    countryCode: null,
    timezone: null,
    linkedinUrl: null,
    weeklyHoursAvailable: null,
    hourlyRate: null,
  },
  complete: false,
  cv: { state: 'none', fileId: null, uploadedAt: null },
};

function deferred<T = Reply>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A session recheck, as when another tab says the session may have changed. */
function recheckHandle() {
  const events = new EventTarget();
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      addEventListener = events.addEventListener.bind(events);
      close() {}
    },
  );
  return () => act(() => void events.dispatchEvent(new MessageEvent('message', { data: 'x' })));
}

/** A draft whose saved CV and details are complete, so Submit is on offer. */
const ready = {
  ...draft,
  steps: draft.steps.map((step) => ({ ...step, state: 'passed' })),
  next: { owner: 'expert', code: 'submit', stepId: null },
  quizAvailable: true,
};
const savedDetails = {
  details: {
    legalName: 'Ada Lovelace',
    phone: '+44 20 7946 0958',
    countryCode: 'GB',
    timezone: 'Europe/London',
    linkedinUrl: null,
    weeklyHoursAvailable: 12,
    hourlyRate: null,
  },
  complete: true,
  cv: { state: 'ready', fileId: 'f0', uploadedAt: '2026-11-30T10:00:00.000000Z' },
};

type Setup = {
  /** Start from a draft that can be submitted. */
  ready?: boolean;
  attach?: () => Reply | Promise<Reply>;
  /** Overrides what the details are read as, for example to fail. */
  details?: () => Reply | Promise<Reply> | undefined;
  me?: () => Reply | Promise<Reply>;
  save?: () => Reply | Promise<Reply>;
  /** Overrides what Submit answers. */
  submit?: () => Reply | Promise<Reply>;
  /** Overrides what the application reads as. */
  application?: () => Reply | Promise<Reply> | undefined;
  storage?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>;
};

/** The application the page asked for, so different applications get different answers. */
function requestedApplication(input: unknown): string {
  if (typeof input === 'object' && input !== null && 'applicationId' in input) {
    const { applicationId: asked } = input;
    if (typeof asked === 'string') return asked;
  }
  return applicationId;
}

function open(setup: Setup = {}) {
  const calls: { path: string; input: unknown }[] = [];
  const api = network((path, input) => {
    calls.push({ path, input });
    switch (path) {
      case 'auth.me':
        return setup.me?.() ?? { data: { user: account } };
      case 'jobs.get':
        return { data: job };
      case 'applications.get':
        return (
          setup.application?.() ?? {
            data: { ...(setup.ready ? ready : draft), id: requestedApplication(input) },
          }
        );
      case 'experts.myDetails':
        return setup.details?.() ?? { data: setup.ready ? savedDetails : emptyDetails };
      case 'applications.mine':
        return {
          data: {
            applications: [
              {
                id: applicationId,
                jobId,
                jobTitle: job.title,
                status: 'draft',
                createdAt: draft.createdAt,
                submittedAt: null,
                next: ready.next,
                quizAvailable: true,
              },
            ],
            nextCursor: null,
          },
        };
      case 'applications.submit':
        return setup.submit?.() ?? { data: { applicationId, status: 'submitted' } };
      case 'applications.withdraw':
        return { data: { applicationId: requestedApplication(input), status: 'withdrawn' } };
      case 'experts.saveMyDetails':
        return setup.save?.() ?? { data: { saved: true } };
      case 'files.requestUpload':
        return {
          data: {
            fileId: 'file-1',
            url: 'https://storage.test/cv',
            headers: { 'Content-Type': 'application/pdf' },
          },
        };
      case 'files.confirmUpload':
        return { data: { fileId: 'file-1' } };
      case 'experts.attachCv':
        return (
          setup.attach?.() ?? { data: { status: 'attached', fileId: 'file-1', parseId: null } }
        );
      default:
        return { data: null };
    }
  });
  vi.stubGlobal('fetch', (resource: RequestInfo | URL, init?: RequestInit) =>
    String(resource).startsWith('https://storage.test')
      ? Promise.resolve(
          setup.storage?.(String(resource), init) ?? new Response(null, { status: 200 }),
        )
      : api(resource, init),
  );
  // The browser's own history, so that the browser's leave warning is wired up too.
  window.history.replaceState({}, '', `/applications/${applicationId}`);
  const router = createAppRouter(createBrowserHistory());
  render(<App router={router} />, { onCaughtError: () => undefined });
  return { router, calls };
}

const legalName = () => screen.findByLabelText(/Legal name/);
const pdf = () => new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' });

async function typeName(text = 'Ada Lovelace') {
  const user = userEvent.setup();
  await user.type(await legalName(), text);
  return user;
}

describe('typed data survives a session recheck', () => {
  it('keeps typed details, a chosen file and no false "saved" message', async () => {
    const recheck = recheckHandle();
    const held = deferred();
    let holding = false;
    open({ me: () => (holding ? held.promise : { data: { user: account } }) });
    const user = await typeName();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    expect(screen.getByText('cv.pdf')).toBeInTheDocument();

    holding = true;
    recheck();
    const gate = document.querySelector('[data-private-page]');
    await waitFor(() => expect(gate).not.toBeVisible());
    await act(async () => held.resolve({ data: { user: account } }));

    await waitFor(() => expect(gate).toBeVisible());
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
    expect(screen.getByText('cv.pdf')).toBeInTheDocument();
    expect(screen.queryByText('Your details are saved.')).toBeNull();
    expect(screen.queryByText(/Your CV is saved/)).toBeNull();
  });

  it('stays visible with its text through an ordinary focus recheck', async () => {
    const held = deferred();
    let holding = false;
    open({ me: () => (holding ? held.promise : { data: { user: account } }) });
    const user = await typeName();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    const gate = document.querySelector('[data-private-page]');
    holding = true;
    fireEvent(window, new Event('focus'));
    expect(gate).toBeVisible();
    await act(async () => held.resolve({ data: { user: account } }));
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
    expect(screen.getByText('cv.pdf')).toBeInTheDocument();
    expect(screen.queryByText('Your details are saved.')).toBeNull();
  });

  it('lets an upload that the recheck interrupted be tried again', async () => {
    const recheck = recheckHandle();
    const held = deferred();
    let holding = false;
    let puts = 0;
    open({
      me: () => (holding ? held.promise : { data: { user: account } }),
      // The first send never finishes by itself, but it stops when it is cancelled, as a real one does.
      storage: (_url, init) => {
        puts += 1;
        if (puts > 1) return new Response(null, { status: 200 });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Cancelled', 'AbortError')),
          );
        });
      },
    });
    await legalName();
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(puts).toBe(1));

    holding = true;
    recheck();
    const gate = document.querySelector('[data-private-page]');
    await waitFor(() => expect(gate).not.toBeVisible());
    await act(async () => held.resolve({ data: { user: account } }));
    await waitFor(() => expect(gate).toBeVisible());

    expect(await screen.findByText('The upload was interrupted. Try again.')).toBeVisible();
    expect(screen.getByText('cv.pdf')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Your CV is saved/)).toBeVisible();
    expect(puts).toBe(2);
  });
});

describe('leaving the page with unsaved changes', () => {
  it('asks first, keeps the text on Stay and goes on Leave', async () => {
    const { router } = open();
    const user = await typeName();
    await user.click(screen.getAllByRole('link', { name: 'My applications' })[0] as HTMLElement);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/not saved/i)).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: 'Stay on this page' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(router.state.location.pathname).toBe(`/applications/${applicationId}`);
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');

    await user.click(screen.getAllByRole('link', { name: 'My applications' })[0] as HTMLElement);
    const second = await screen.findByRole('alertdialog');
    await user.click(within(second).getByRole('button', { name: 'Leave this page' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/applications'));
  });

  it('asks before the browser leaves, and not when nothing was typed', async () => {
    open();
    await legalName();
    const quiet = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(quiet);
    expect(quiet.defaultPrevented).toBe(false);

    await typeName();
    const asked = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(asked);
    expect(asked.defaultPrevented).toBe(true);
  });

  it('asks for a chosen CV until it is saved, and not after it is removed or saved', async () => {
    open();
    await legalName();
    const user = userEvent.setup();
    const asked = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(asked()).toBe(false);
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    expect(asked()).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expect(asked()).toBe(false);
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByText(/Your CV is saved/)).toBeVisible();
    expect(asked()).toBe(false);
  });

  it('still asks while a save runs and after it fails, and stops asking once it saved', async () => {
    const saving = deferred();
    let attempt = 0;
    const { router } = open({
      save: () => {
        attempt += 1;
        return attempt === 1 ? saving.promise : { data: { saved: true } };
      },
    });
    const user = await typeName();
    fireEvent.change(screen.getByLabelText(/Phone number/), {
      target: { value: '+44 20 7946 0958' },
    });
    fireEvent.change(screen.getByLabelText(/Country code/), { target: { value: 'GB' } });
    fireEvent.change(screen.getByLabelText(/Time zone/), { target: { value: 'Europe/London' } });
    fireEvent.change(screen.getByLabelText(/Hours available/), { target: { value: '12' } });
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(attempt).toBe(1));

    // During the save.
    const during = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);

    // After it fails.
    await act(async () => saving.resolve({ reason: 'internal_error' }));
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeVisible();
    expect(screen.queryByText('Your details are saved.')).toBeNull();
    const failed = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(failed);
    expect(failed.defaultPrevented).toBe(true);

    // After a real save.
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Your details are saved.')).toBeVisible();
    const saved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);
    await user.click(screen.getAllByRole('link', { name: 'My applications' })[0] as HTMLElement);
    await waitFor(() => expect(router.state.location.pathname).toBe('/applications'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('never blocks a forced sign-out', async () => {
    const recheck = recheckHandle();
    let signedOut = false;
    const { router } = open({ me: () => ({ data: { user: signedOut ? null : account } }) });
    await typeName();
    signedOut = true;
    recheck();
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(router.state.location.pathname).toBe('/sign-in');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByLabelText(/Legal name/)).toBeNull();
  });
});

const reviewing = {
  ...ready,
  status: 'submitted',
  next: { owner: 'ops', code: 'review', stepId: null },
  canWithdraw: true,
};

describe('Submit locks the page until it has an answer', () => {
  const submitClick = async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    return user;
  };
  const expectLocked = () => {
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save details' })).toBeDisabled();
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeDisabled();
  };
  const expectFree = () => {
    expect(screen.getByLabelText(/Legal name/)).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save details' })).toBeEnabled();
    expect(screen.getByLabelText('Your CV')).toBeEnabled();
  };

  it('locks details, CV and Withdraw from the click, and shows the result', async () => {
    const answer = deferred();
    let submitted = false;
    open({
      ready: true,
      submit: () => answer.promise,
      application: () => (submitted ? { data: reviewing } : undefined),
    });
    await submitClick();
    expectLocked();
    submitted = true;
    await act(async () => answer.resolve({ data: { applicationId, status: 'submitted' } }));
    expect(
      await screen.findByText(
        'Our team is reviewing your application. You do not need to do anything.',
      ),
    ).toBeVisible();
  });

  it('unlocks again after a definite refusal, and offers Submit again', async () => {
    const { calls } = open({ ready: true, submit: () => ({ reason: 'invalid_input' }) });
    await submitClick();
    await screen.findByRole('alert');
    await waitFor(() => expectFree());
    expectReady();
    expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1);
  });

  it('never sends Submit again after a lost reply, and says it may have been submitted', async () => {
    let applied = false;
    const { calls } = open({
      ready: true,
      submit: () => ({ reason: 'database_unavailable' }),
      application: () => (applied ? { data: reviewing } : undefined),
    });
    const user = await submitClick();
    expect(await screen.findByText(/may have been submitted/)).toBeVisible();
    expectBlocked();
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    // Clicking the blocked button sends nothing, and the page asks the server instead.
    await user.click(submitControl());
    const reads = calls.filter(({ path }) => path === 'applications.get').length;
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'applications.get').length).toBeGreaterThan(reads),
    );
    expect(screen.getByText(/may have been submitted/)).toBeVisible();
    expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1);
    // Once the server shows a result, the page shows it.
    applied = true;
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(
      await screen.findByText(
        'Our team is reviewing your application. You do not need to do anything.',
      ),
    ).toBeVisible();
    expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1);
  });

  // Changed result: the message used to say "changed in another tab". The page cannot know what
  // changed the application, so it now says only that it changed.
  it('says so when the application changed under unsaved work, without naming a cause', async () => {
    let other = false;
    open({ ready: true, application: () => (other ? { data: reviewing } : undefined) });
    await submitButtonReady();
    await userEvent.setup().type(screen.getByLabelText(/Legal name/), ' X');
    other = true;
    fireEvent(window, new Event('focus'));
    expect(
      await screen.findByText(
        'This application has changed, so your unsaved changes were not used.',
      ),
    ).toBeVisible();
    expect(screen.queryByText(/another tab/)).toBeNull();
  });

  it('asks first before withdrawing with unsaved work, and does not confirm by itself', async () => {
    const { calls } = open({ ready: true });
    const user = userEvent.setup();
    await submitButtonReady();
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    await user.click(screen.getByRole('button', { name: 'Withdraw application' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('You have changes that are not saved. They will be lost.');
    expect(calls.some(({ path }) => path === 'applications.withdraw')).toBe(false);
  });

  const submitButtonReady = () => screen.findByRole('button', { name: 'Submit application' });
});

describe('Hiding the page keeps what a lost save sent', () => {
  it('keeps a save that was running when the page was hidden, so a later read cannot unblock', async () => {
    const recheck = recheckHandle();
    const hiddenCheck = deferred();
    let holding = false;
    const first = deferred();
    let saves = 0;
    const read = deferred();
    let reads = 0;
    open({
      ready: true,
      me: () => (holding ? hiddenCheck.promise : { data: { user: account } }),
      save: () => {
        saves += 1;
        return saves === 1 ? first.promise : { reason: 'invalid_input' };
      },
      details: () => {
        reads += 1;
        // Read 1 loads the form, read 2 is the page's own refresh when it is shown again, and
        // read 3 is the check after the second save.
        return reads <= 2 ? undefined : read.promise;
      },
    });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(saves).toBe(1));

    // The page is hidden while the save is running, then shown again.
    holding = true;
    recheck();
    const gate = document.querySelector('[data-private-page]');
    await waitFor(() => expect(gate).not.toBeVisible());
    await act(async () => hiddenCheck.resolve({ data: { user: account } }));
    await waitFor(() => expect(gate).toBeVisible());
    await act(async () => first.resolve({ reason: 'invalid_input' }));
    await waitFor(() => expect(screen.getByText(/Save your details again\./)).toBeVisible());
    await waitFor(() => expect(reads).toBe(2));

    // The person puts the originals back and saves them. That save is refused.
    await user.type(name, '{Backspace}{Backspace}');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(reads).toBe(3));
    // A read that shows the originals must not unlock Submit: the first save may still land.
    await act(async () => read.resolve({ data: savedDetails }));
    await act(async () => {});
    expectBlocked();
    expect(screen.getByText(/Save your details again\./)).toBeVisible();
  });
});

const withdrawn = {
  ...ready,
  status: 'withdrawn',
  next: { owner: 'none', code: 'withdrawn', stepId: null },
  canWithdraw: false,
};

describe('what the page remembers about its draft', () => {
  const clickSubmit = async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    return user;
  };

  it('frees Withdraw once a lost Submit turns out to have worked', async () => {
    let applied = false;
    open({
      ready: true,
      submit: () => ({ reason: 'database_unavailable' }),
      application: () => (applied ? { data: reviewing } : undefined),
    });
    const user = await clickSubmit();
    await screen.findByText(/may have been submitted/);
    expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeDisabled();
    applied = true;
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByText(/reviewing your application/);
    expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeEnabled();
  });

  it('frees Withdraw after a normal Submit', async () => {
    let applied = false;
    open({
      ready: true,
      submit: () => {
        applied = true;
        return { data: { applicationId, status: 'submitted' } };
      },
      application: () => (applied ? { data: reviewing } : undefined),
    });
    await clickSubmit();
    await screen.findByText(/reviewing your application/);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeEnabled(),
    );
  });

  it('does not blame another tab when this page withdrew with unsaved work', async () => {
    let gone = false;
    const { calls } = open({
      ready: true,
      application: () => (gone ? { data: withdrawn } : undefined),
    });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    await user.click(screen.getByRole('button', { name: 'Withdraw application' }));
    const dialog = await screen.findByRole('alertdialog');
    gone = true;
    await user.click(within(dialog).getByRole('button', { name: 'Withdraw application' }));
    await screen.findByText(/You withdrew this application/);
    expect(calls.filter(({ path }) => path === 'applications.withdraw')).toHaveLength(1);
    expect(screen.queryByText(/has changed, so your unsaved changes/)).toBeNull();
  });

  it('does not say what happened to unsaved changes after an uncertain save', async () => {
    let other = false;
    open({
      ready: true,
      save: () => ({ reason: 'database_unavailable' }),
      application: () => (other ? { data: reviewing } : undefined),
    });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await screen.findByText(/Save your details again\./);
    other = true;
    fireEvent(window, new Event('focus'));
    expect(
      await screen.findByText(/We cannot tell whether your unsaved changes were used/),
    ).toBeVisible();
    expect(screen.queryByText(/were not used/)).toBeNull();
  });

  it('still says it changed, and keeps its state through hide and show', async () => {
    const recheck = recheckHandle();
    const hiddenCheck = deferred();
    let holding = false;
    let other = false;
    open({
      ready: true,
      me: () => (holding ? hiddenCheck.promise : { data: { user: account } }),
      application: () => (other ? { data: reviewing } : undefined),
    });
    await screen.findByRole('button', { name: 'Submit application' });
    await userEvent.setup().type(screen.getByLabelText(/Legal name/), ' X');
    holding = true;
    recheck();
    const gate = document.querySelector('[data-private-page]');
    await waitFor(() => expect(gate).not.toBeVisible());
    await act(async () => hiddenCheck.resolve({ data: { user: account } }));
    await waitFor(() => expect(gate).toBeVisible());
    other = true;
    fireEvent(window, new Event('focus'));
    expect(
      await screen.findByText(/has changed, so your unsaved changes were not used/),
    ).toBeVisible();
  });
});

describe('a lost Submit is remembered when the person leaves and comes back', () => {
  const leaveAndReturn = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getAllByRole('link', { name: 'My applications' })[0] as HTMLElement);
    const back = await screen.findByRole('link', {
      name: 'Open your application for Clinical reviewer',
    });
    await user.click(back);
    await screen.findByRole('heading', { name: 'Clinical reviewer', level: 2 });
  };
  const submitCount = (calls: { path: string }[]) =>
    calls.filter(({ path }) => path === 'applications.submit').length;

  it('does not offer Submit again after a lost reply', async () => {
    const { calls } = open({ ready: true, submit: () => ({ reason: 'database_unavailable' }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await screen.findByText(/may have been submitted/);
    await leaveAndReturn(user);
    expect(await screen.findByText(/may have been submitted/)).toBeVisible();
    expectBlocked();
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    await user.click(submitControl());
    expect(submitCount(calls)).toBe(1);
  });

  it('does not offer Submit again when the person left while the request was running', async () => {
    const answer = deferred();
    const { calls } = open({ ready: true, submit: () => answer.promise });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await leaveAndReturn(user);
    // Changed result. The answer is not lost yet, so the page must not say that it is.
    expect(await screen.findByText(/still waiting for the answer/)).toBeVisible();
    expect(screen.queryByText(/may have been submitted/)).toBeNull();
    expectBlocked();
    await user.click(submitControl());
    expect(submitCount(calls)).toBe(1);
    // The old request ends with a definite refusal, so another try is allowed once checked.
    await act(async () => answer.resolve({ reason: 'invalid_input' }));
    // Changed result. Before, the person had to press Check again. The marker is now read by the
    // page as it changes, so the definite refusal releases it at once.
    await waitFor(() => expectReady());
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('allows another try after a definite refusal and a return', async () => {
    const { calls } = open({ ready: true, submit: () => ({ reason: 'invalid_input' }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await screen.findByRole('alert');
    await waitFor(() => expectReady());
    await leaveAndReturn(user);
    await screen.findByRole('button', { name: 'Submit application' });
    expectReady();
    expect(screen.queryByText(/may have been submitted/)).toBeNull();
    expect(submitCount(calls)).toBe(1);
  });
});

describe('markers last for one sign-in and one account, and no longer', () => {
  /** The session changes under the page, as when another tab signs in again. */
  async function newSignIn(user: typeof account) {
    const key = 'aptura:expert:session-change';
    localStorage.setItem(key, `${crypto.randomUUID()}:settled`);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
      void user;
    });
  }
  const other = {
    ...account,
    id: '4f5c2b9a-1d2e-4a3b-8c7d-0e1f2a3b4c5d',
    fullName: 'Taylor Example',
  };
  const leaveAndReturn = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getAllByRole('link', { name: 'My applications' })[0] as HTMLElement);
    // The unsaved details ask first, and the person chooses to leave.
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Leave this page',
      }),
    );
    await user.click(
      await screen.findByRole('link', { name: 'Open your application for Clinical reviewer' }),
    );
    await screen.findByRole('heading', { name: 'Clinical reviewer', level: 2 });
  };

  it.each([
    ['signing in again to the same account', account],
    ['a different account', other],
  ])('a lost Submit is forgotten after %s', async (_label, signedIn) => {
    let who = account;
    const { calls } = open({
      ready: true,
      me: () => ({ data: { user: who } }),
      submit: () => ({ reason: 'database_unavailable' }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await screen.findByText(/may have been submitted/);
    who = signedIn;
    await newSignIn(signedIn);
    await screen.findByRole('button', { name: 'Submit application' });
    expect(screen.queryByText(/may have been submitted/)).toBeNull();
    expectReady();
    expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1);
  });

  it('a lost Submit on one application is not picked up by another', async () => {
    const { router } = open({ ready: true, submit: () => ({ reason: 'database_unavailable' }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await screen.findByText(/may have been submitted/);
    await act(() => router.navigate({ to: '/applications/9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d' }));
    await screen.findByRole('button', { name: 'Submit application' });
    expect(screen.queryByText(/may have been submitted/)).toBeNull();
    expectReady();
  });

  describe('an uncertain details save', () => {
    const lostSave = () => open({ ready: true, save: () => ({ reason: 'database_unavailable' }) });
    const loseOne = async (user: ReturnType<typeof userEvent.setup>) => {
      await screen.findByRole('button', { name: 'Submit application' });
      await user.type(screen.getByLabelText(/Legal name/), ' X');
      await user.click(screen.getByRole('button', { name: 'Save details' }));
      await waitFor(() => expect(screen.getByText(/Save your details again\./)).toBeVisible());
    };

    it('is remembered after leaving the page and coming back, with no values', async () => {
      lostSave();
      const user = userEvent.setup();
      await loseOne(user);
      await leaveAndReturn(user);
      await waitFor(() => expect(screen.getByText(/Save your details again\./)).toBeVisible());
      expectBlocked();
      expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
      expect(screen.queryByDisplayValue('Ada Lovelace X')).toBeNull();
    });

    describe('while the details form is not on screen', () => {
      /** Loses one save, then loses access on the next, which also clears the cached details. */
      async function loseSaveThenAccess() {
        let saves = 0;
        let read: (() => Reply | Promise<Reply>) | undefined;
        const { router, calls } = open({
          ready: true,
          save: () => {
            saves += 1;
            return { reason: saves === 1 ? 'database_unavailable' : 'not_found' };
          },
          details: () => read?.(),
        });
        const user = userEvent.setup();
        await loseOne(user);
        await user.click(screen.getByRole('button', { name: 'Save details' }));
        // Losing access hides the whole page, not only the details.
        await screen.findByText('This application is unavailable');
        return {
          calls,
          user,
          router,
          setRead: (next: () => Reply | Promise<Reply>) => {
            read = next;
          },
          expectNoSubmit: async () => {
            expect(screen.queryByLabelText(/Legal name/)).toBeNull();
            expectBlocked();
            // The form is not there, so the note says to load it first.
            expect(submitControl()).toHaveAccessibleDescription(/load them first with Try again/);
            submitControl().focus();
            await user.click(submitControl());
            await user.keyboard('{Enter}');
            await user.keyboard(' ');
            expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(0);
          },
        };
      }

      it('hides Submit after access is lost, and keeps it blocked after Retry', async () => {
        const { user, router, calls } = await loseSaveThenAccess();
        const { queryClient } = router.options.context.session.getSnapshot().scope;
        expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
        expect(screen.queryByLabelText(/Legal name/)).toBeNull();
        expect(hasUncertain(queryClient, account.id)).toBe(true);
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        await screen.findByLabelText(/Legal name/);
        expectBlocked();
        expect(hasUncertain(queryClient, account.id)).toBe(true);
        await user.click(submitControl());
        expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(0);
      });

      it('keeps Submit blocked while Retry reads the details', async () => {
        const { user, setRead, expectNoSubmit } = await loseSaveThenAccess();
        const held = deferred();
        setRead(() => held.promise);
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        await screen.findByText('Loading your details…');
        await expectNoSubmit();
        await act(async () => held.resolve({ data: savedDetails }));
        await screen.findByLabelText(/Legal name/);
        expectBlocked();
      });

      it.each([
        ['is held', () => new Promise<Reply>(() => undefined), 'Loading your details…'],
        ['fails', (): Reply => ({ reason: 'database_unavailable' }), 'Could not load your details'],
      ] as const)(
        'keeps Submit blocked after coming back when the read %s',
        async (_, read, text) => {
          const { router, setRead, expectNoSubmit } = await loseSaveThenAccess();
          setRead(read);
          await act(() => router.navigate({ to: '/applications', ignoreBlocker: true }));
          await screen.findByRole('link', { name: 'Open your application for Clinical reviewer' });
          await act(() =>
            router.navigate({ to: `/applications/${applicationId}`, ignoreBlocker: true }),
          );
          await screen.findByRole('button', { name: 'Submit application' });
          await screen.findByText(text);
          await expectNoSubmit();
        },
      );
    });

    it.each([
      ['signing in again to the same account', account],
      ['a different account', other],
    ])('is forgotten after %s', async (_label, signedIn) => {
      let who = account;
      open({
        ready: true,
        me: () => ({ data: { user: who } }),
        save: () => ({ reason: 'database_unavailable' }),
      });
      const user = userEvent.setup();
      await loseOne(user);
      who = signedIn;
      await newSignIn(signedIn);
      await screen.findByRole('button', { name: 'Submit application' });
      expect(screen.queryByText(/Save your details again\./)).toBeNull();
      expectReady();
    });
  });
});

describe('a blocked Submit cannot be sent by click, Enter or Space', () => {
  const press = async (user: ReturnType<typeof userEvent.setup>) => {
    const control = submitControl();
    control.focus();
    await user.click(control);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
  };
  const sent = (calls: { path: string }[]) =>
    calls.filter(({ path }) => path === 'applications.submit').length;

  it('with a chosen CV that is not uploaded', async () => {
    const { calls } = open({ ready: true });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    expectBlocked();
    await press(user);
    expect(sent(calls)).toBe(0);
  });

  it('with unsaved details', async () => {
    const { calls } = open({ ready: true });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    expectBlocked();
    await press(user);
    expect(sent(calls)).toBe(0);
  });

  it('after a lost Submit reply', async () => {
    const { calls } = open({ ready: true, submit: () => ({ reason: 'database_unavailable' }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await screen.findByText(/may have been submitted/);
    expectBlocked();
    await press(user);
    expect(sent(calls)).toBe(1);
  });

  it('while details are saving', async () => {
    const saving = deferred();
    const { calls } = open({ ready: true, save: () => saving.promise });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await screen.findByText(/Wait for your details to finish saving/);
    expectBlocked();
    await press(user);
    expect(sent(calls)).toBe(0);
    await act(async () => saving.resolve({ data: { saved: true } }));
  });
});

describe('Submit that never left', () => {
  it('says it was not sent, releases only that attempt and allows another try', async () => {
    let down = false;
    const { calls } = open({
      ready: true,
      me: () => (down ? { reason: 'database_unavailable' } : { data: { user: account } }),
    });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    // The session check fails first, so the request cannot leave.
    down = true;
    fireEvent(window, new Event('focus'));
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'auth.me').length).toBeGreaterThan(1),
    );
    await user.click(submitControl());
    expect(await screen.findByText(/Submit was not sent, so nothing was submitted/)).toBeVisible();
    expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(0);
    expect(screen.queryByText(/may have been submitted/)).toBeNull();
    expect(screen.getByLabelText(/Legal name/)).toBeEnabled();
    // The check works again, so a second try goes through.
    down = false;
    const checks = calls.filter(({ path }) => path === 'auth.me').length;
    fireEvent(window, new Event('focus'));
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'auth.me').length).toBeGreaterThan(checks),
    );
    await waitFor(() => expect(screen.queryByText('Connection problem')).toBeNull());
    await user.click(submitControl());
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1),
    );
  });
});

describe('Submit while the session check and the final refresh are held', () => {
  it('starts nothing while the session check before Submit is held', async () => {
    const check = deferred();
    let holding = false;
    const { calls } = open({
      ready: true,
      me: () => (holding ? check.promise : { data: { user: account } }),
    });
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Submit application' });
    holding = true;
    fireEvent(window, new Event('focus'));
    await user.click(submitControl());
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    expect(name).toHaveValue('Ada Lovelace');
    expect(screen.queryByText('cv.pdf')).toBeNull();
    expect(
      calls.filter(({ path }) => ['experts.saveMyDetails', 'files.requestUpload'].includes(path)),
    ).toHaveLength(0);
    await act(async () => check.resolve({ data: { user: account } }));
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1),
    );
  });

  it('stays locked while the final refresh after Submit is held, then shows the result', async () => {
    const refresh = deferred();
    let submitted = false;
    let held = false;
    open({
      ready: true,
      submit: () => {
        submitted = true;
        return { data: { applicationId, status: 'submitted' } };
      },
      application: () => {
        if (!submitted || held) return undefined;
        held = true;
        return refresh.promise as never;
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(held).toBe(true));
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeDisabled();
    await act(async () => refresh.resolve({ data: reviewing }));
    expect(await screen.findByText(/reviewing your application/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeEnabled();
  });
});

// Submit stays focusable while it is blocked, so keyboard and screen-reader users can find
// the reason. It says so with `aria-disabled`, and clicking it sends nothing.
const submitControl = () => screen.getByRole('button', { name: 'Submit application' });
function expectBlocked() {
  expect(submitControl()).toHaveAttribute('aria-disabled', 'true');
  expect(submitControl()).not.toBeDisabled();
}
function expectReady() {
  expect(submitControl()).not.toHaveAttribute('aria-disabled', 'true');
  expect(submitControl()).toBeEnabled();
}

describe('Submit while something is unsaved', () => {
  const submitButton = () => screen.findByRole('button', { name: 'Submit application' });
  const blockedNote = () => screen.queryByText(/so you cannot submit yet/);
  const submits = (calls: { path: string }[]) =>
    calls.filter(({ path }) => path === 'applications.submit').length;
  const file = () => screen.getByLabelText('Your CV');
  const SAVE_OR_CHANGE_BACK =
    'Save your details. If you changed them, you can also change them back to what you last saved.';

  it('is on offer when nothing is unsaved', async () => {
    open({ ready: true });
    await submitButton();
    expectReady();
    expect(blockedNote()).toBeNull();
  });

  it('is blocked by a chosen CV until it is uploaded, and sends nothing meanwhile', async () => {
    const { calls } = open({ ready: true });
    const user = userEvent.setup();
    await submitButton();
    await user.upload(file(), pdf());
    const button = screen.getByRole('button', { name: 'Submit application' });
    expectBlocked();
    expect(blockedNote()).toHaveTextContent('Upload your chosen CV, or remove it.');
    button.focus();
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleDescription(/Upload your chosen CV/);
    await user.click(button);
    expect(submits(calls)).toBe(0);
    expect(calls.some(({ path }) => path === 'files.requestUpload')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/Your CV is saved\. Applications will use/);
    await waitFor(() => expectReady());
    expect(blockedNote()).toBeNull();
  });

  it('works again when the chosen CV is removed', async () => {
    open({ ready: true });
    const user = userEvent.setup();
    await submitButton();
    await user.upload(file(), pdf());
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expectReady();
  });

  it('stays blocked while the CV upload runs and after it fails, and can be fixed', async () => {
    const sending = deferred<Response>();
    let puts = 0;
    open({
      ready: true,
      storage: () => {
        puts += 1;
        return puts === 1 ? sending.promise : new Response(null, { status: 500 });
      },
    });
    const user = userEvent.setup();
    await submitButton();
    await user.upload(file(), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(puts).toBe(1));
    expectBlocked();
    await act(async () => sending.resolve(new Response(null, { status: 500 })));
    expect(await screen.findByRole('alert')).toBeVisible();
    expectBlocked();
    // The expert can still undo it.
    await user.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expectReady();
  });

  it('stays blocked for a file that is not allowed, until it is removed', async () => {
    open({ ready: true });
    const user = userEvent.setup({ applyAccept: false });
    await submitButton();
    await user.upload(file(), new File(['x'], 'cv.png', { type: 'image/png' }));
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Remove cv.png' }));
    expectReady();
  });

  it('is blocked by unsaved details, and works again once they are put back', async () => {
    const { calls } = open({ ready: true });
    const user = userEvent.setup();
    await submitButton();
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    const button = screen.getByRole('button', { name: 'Submit application' });
    expectBlocked();
    expect(blockedNote()).toHaveTextContent(SAVE_OR_CHANGE_BACK);
    await user.click(button);
    expect(submits(calls)).toBe(0);
    await user.type(name, '{Backspace}{Backspace}');
    expectReady();
  });

  it('stays blocked while details save and after a failed save, then works once saved', async () => {
    const saving = deferred();
    let saves = 0;
    open({
      ready: true,
      save: () => {
        saves += 1;
        return saves === 1
          ? saving.promise
          : saves === 2
            ? { reason: 'internal_error' }
            : { data: { saved: true } };
      },
    });
    const user = userEvent.setup();
    await submitButton();
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(saves).toBe(1));
    expectBlocked();
    await act(async () => saving.resolve({ reason: 'internal_error' }));
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeVisible();
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(saves).toBe(2));
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeVisible();
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expectReady());
  });

  it('waits for a running save even if the fields were changed back, then sees what was saved', async () => {
    const saving = deferred();
    let saves = 0;
    open({
      ready: true,
      save: () => {
        saves += 1;
        return saving.promise;
      },
    });
    const user = userEvent.setup();
    await submitButton();
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(saves).toBe(1));
    await user.type(name, '{Backspace}{Backspace}');
    expect(name).toHaveValue('Ada Lovelace');
    expectBlocked();
    expect(blockedNote()).toHaveTextContent('Wait for your details to finish saving.');
    expect(blockedNote()).not.toHaveTextContent('change them back');
    await act(async () => saving.resolve({ data: { saved: true } }));
    // The server now holds the version with " X", which is not what is on screen.
    await waitFor(() => expect(blockedNote()).toHaveTextContent('Save your details'));
    expectBlocked();
    await user.type(name, ' X');
    await waitFor(() => expectReady());
  });

  it('does not unblock after a lost reply until a save or a fresh read confirms it', async () => {
    let reads = 0;
    let saves = 0;
    open({
      ready: true,
      save: () => {
        saves += 1;
        return saves === 1 ? { reason: 'database_unavailable' } : { data: { saved: true } };
      },
      // The first read loads the form. The check after the lost reply cannot get through.
      details: () => {
        reads += 1;
        return reads === 1 ? undefined : { reason: 'database_unavailable' };
      },
    });
    const user = userEvent.setup();
    await submitButton();
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(blockedNote()).toHaveTextContent('Save your details again.'));
    await user.type(name, '{Backspace}{Backspace}');
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expectReady());
  });

  it('stays blocked after a lost reply even when the read still shows the old details', async () => {
    // The lost save may still be running on the server, so an old read proves nothing.
    let saves = 0;
    open({
      ready: true,
      save: () => {
        saves += 1;
        return saves === 1 ? { reason: 'database_unavailable' } : { data: { saved: true } };
      },
    });
    const user = userEvent.setup();
    await submitButton();
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(blockedNote()).toHaveTextContent('Save your details again.'));
    await user.type(name, '{Backspace}{Backspace}');
    expect(name).toHaveValue('Ada Lovelace');
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expectReady());
  });

  it('tells the person to save again after a refused save that was changed back meanwhile', async () => {
    const saving = deferred();
    let saves = 0;
    open({
      ready: true,
      save: () => {
        saves += 1;
        return saves === 1 ? saving.promise : { data: { saved: true } };
      },
    });
    const user = userEvent.setup();
    await submitButton();
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(saves).toBe(1));
    await user.type(name, '{Backspace}{Backspace}');
    await act(async () => saving.resolve({ reason: 'invalid_input' }));
    // The fields already match the saved details, yet a failed save still counts as unsaved.
    await waitFor(() => expect(blockedNote()).toHaveTextContent(SAVE_OR_CHANGE_BACK));
    expect(name).toHaveValue('Ada Lovelace');
    expectBlocked();
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expectReady());
  });

  it('stays blocked for a running details save when a CV is chosen and removed', async () => {
    const saving = deferred();
    open({ ready: true, save: () => saving.promise });
    const user = userEvent.setup();
    await submitButton();
    const name = screen.getByLabelText(/Legal name/);
    await user.type(name, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    // Back to the old text, so only the running save is holding Submit.
    await user.type(name, '{Backspace}{Backspace}');
    await user.upload(file(), pdf());
    await user.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expectBlocked();
    expect(blockedNote()).toHaveTextContent('Wait for your details to finish saving.');
    await act(async () => saving.resolve({ data: { saved: true } }));
    // The server holds the text with " X", so the old text on screen is now the unsaved one.
    await waitFor(() => expect(blockedNote()).toHaveTextContent('Save your details.'));
    expectBlocked();
    await user.type(name, ' X');
    await waitFor(() => expectReady());
  });

  it('stays blocked when both are unsaved and only one is fixed', async () => {
    open({ ready: true });
    const user = userEvent.setup();
    await submitButton();
    await user.type(screen.getByLabelText(/Legal name/), ' X');
    await user.upload(file(), pdf());
    expect(blockedNote()).toHaveTextContent(/Upload your chosen CV.*Save your details/);
    await user.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expectBlocked();
    expect(blockedNote()).toHaveTextContent(SAVE_OR_CHANGE_BACK);
    expect(blockedNote()).not.toHaveTextContent('Upload your chosen CV');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expectReady());
  });
});
