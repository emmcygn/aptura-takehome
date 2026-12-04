// @vitest-environment jsdom
/*
 * These tests run the attempt page inside the real app shell: the real router, the real session
 * and a fake network. They check that typed answers survive going to another page and coming
 * back, a session check, and a reply that is lost or late, and that they never reach anyone else.
 */
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TRPCClientError } from '@trpc/client';
import { HttpFailure } from '../../problems';
import { App, createAppRouter } from '../../router';
import { peekQueue } from './attempt-queues';
import { beginHandIn, handInUnsure } from './hand-in';
import { lostNoticeFor, noteLostAnswers } from './lost-answers';
import { attemptGateKey, gateFor } from './refusal-gate';
import { SITE } from '../../site';
import { account, network, type Reply } from '../../test/network';
import { ATTEMPT, content, mineAttempt, minePage, resultView, STEP } from './test-kit';

const other = {
  ...account,
  id: 'e5ebaca8-e4ce-4df1-9c71-120b262f0d2f',
  email: 'sam@example.test',
  fullName: 'Sam Example',
};

type Choice = { type: 'choices'; optionIds: string[] };
type SaveInput = {
  attemptId: string;
  saveId: string;
  baseRevision: number;
  changes: Record<string, Choice | null>;
};

/** A server that saves answers the way the real one does, and can be told to misbehave. */
function fakeServer() {
  const server = {
    revision: 0,
    answers: {} as Record<string, Choice>,
    lastSaveId: '',
    user: account as typeof account | null,
    saves: [] as SaveInput[],
    /** Replies are held until `release()`. */
    hold: false,
    /** The next saves reach the server, but their replies are lost. */
    lose: 0,
    /** Saves never reach the server. */
    offline: false,
    /** Every save gets this answer. */
    refuse: null as Reply | null,
    attemptFails: false,
    /** Reading the attempt gets this answer instead. */
    attemptRefuse: null as Reply | null,
    /** The attempt was handed in. */
    submitted: false,
    /** The next hand-in reaches the server, but its reply is lost. */
    loseSubmit: false,
    /** The attempt has a time limit, so its page checks for changes when the window is focused. */
    timed: false,
    sessionHold: null as Promise<Reply> | null,
    held: [] as Array<() => void>,
    release() {
      for (const release of server.held.splice(0)) release();
    },
    respond: async (path: string, input: unknown): Promise<Reply> => {
      if (path === 'auth.me') return server.sessionHold ?? { data: { user: server.user } };
      if (path === 'auth.signOut') {
        server.user = null;
        return { data: { ok: true } };
      }
      if (path === 'auth.signIn') {
        server.user = other;
        return { data: { user: other } };
      }
      if (path === 'assessments.delivery.listMine') {
        return { data: { steps: [], attempts: [], nextCursor: null } };
      }
      if (path === 'assessments.delivery.getAttempt') {
        if (server.attemptFails) throw new TypeError('Network unreachable');
        if (server.attemptRefuse) return server.attemptRefuse;
        return {
          data: {
            progress: progress(),
            title: 'Protocol quiz',
            kind: 'quiz',
            content,
            versionRules: {
              passScore: 60,
              maxAttempts: 2,
              retakeCooldownHours: 0,
              timeLimitSeconds: null,
              resultValidDays: 365,
            },
          },
        };
      }
      if (path === 'assessments.delivery.submit') {
        server.submitted = true;
        if (server.loseSubmit) throw new TypeError('Network unreachable');
        return { data: { outcome: 'submitted', attempt: progress() } };
      }
      if (path === 'assessments.delivery.getResult') {
        return {
          data: resultView({ next: 'ops' }, progress()),
        };
      }
      if (path === 'assessments.delivery.saveAnswers') {
        const save = input as SaveInput;
        server.saves.push(save);
        if (server.offline) throw new TypeError('Network unreachable');
        if (server.refuse) {
          const refusal = server.refuse;
          if (!server.hold) return refusal;
          return new Promise<Reply>((resolve) => server.held.push(() => resolve(refusal)));
        }
        const reply: Reply = { data: apply(save) };
        if (server.lose > 0) {
          server.lose -= 1;
          throw new TypeError('Network unreachable');
        }
        if (!server.hold) return reply;
        return new Promise<Reply>((resolve) => server.held.push(() => resolve(reply)));
      }
      throw new Error(`Unexpected request ${path}`);
    },
  };

  function progress() {
    return {
      attemptId: ATTEMPT,
      state: server.submitted ? 'waiting' : 'open',
      endReason: server.submitted ? 'handed_in' : null,
      revision: server.revision,
      savedAt: server.revision ? '2026-12-01T10:42:00.000Z' : null,
      answers: structuredClone(server.answers),
      serverNow: new Date().toISOString(),
      dueAt: server.timed ? new Date(Date.now() + 3_600_000).toISOString() : null,
      cutoffAt: server.timed ? new Date(Date.now() + 3_605_000).toISOString() : null,
    };
  }

  function apply(save: SaveInput) {
    if (save.saveId === server.lastSaveId) return { outcome: 'saved', attempt: progress() };
    if (save.baseRevision !== server.revision) return { outcome: 'stale', attempt: progress() };
    for (const [id, answer] of Object.entries(save.changes)) {
      if (answer === null) delete server.answers[id];
      else server.answers[id] = answer;
    }
    server.revision += 1;
    server.lastSaveId = save.saveId;
    return { outcome: 'saved', attempt: progress() };
  }

  return server;
}

const opened: Array<ReturnType<typeof createAppRouter>> = [];

function open(path: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  opened.push(router);
  render(<App router={router} />, { onCaughtError: () => undefined });
  return router;
}

const attemptPath = `/assessments/${ATTEMPT}`;
const wait = { timeout: 8_000 };
vi.setConfig({ testTimeout: 30_000 });

function typeRed() {
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
}
/** Going to a question, even the one on show, sends the save straight away. */
function sendNow() {
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
}
async function openAttempt(server: ReturnType<typeof fakeServer>) {
  network(server.respond);
  const router = open(attemptPath);
  await screen.findByRole('radio', { name: 'Red' }, wait);
  return router;
}
async function goTo(router: ReturnType<typeof open>, to: string) {
  await act(() => router.navigate({ to }));
}
async function showsAttemptAgain(router: ReturnType<typeof open>) {
  await goTo(router, attemptPath);
  return screen.findByRole('radio', { name: 'Red' }, wait);
}
function unloadWarns() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}
const marker = `aptura:${SITE}:session-change`;

afterEach(() => {
  vi.restoreAllMocks();
  // A test's sign-in ends with the test. Queues and warnings are kept per sign-in, in memory, so
  // one left behind would otherwise show up in the next test.
  for (const router of opened.splice(0)) {
    router.options.context.session.getSnapshot().scope.dispose();
  }
});

describe('going to another page and coming back', () => {
  it('keeps saving while the expert is elsewhere, and says Saved only when the server has it', async () => {
    const server = fakeServer();
    server.hold = true;
    const router = await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    const confirm = vi.spyOn(window, 'confirm');
    await goTo(router, '/assessments');
    await screen.findByRole('heading', { name: 'My assessments', level: 1 });
    // Moving between pages keeps the answers, so it asks nothing. Closing the tab still would.
    expect(confirm).not.toHaveBeenCalled();
    expect(unloadWarns()).toBe(true);
    await act(async () => server.release());
    await waitFor(() => expect(unloadWarns()).toBe(false), wait);
    expect(await showsAttemptAgain(router)).toBeChecked();
    expect(await screen.findByText(/All answers saved at/)).toBeVisible();
    expect(server.saves).toHaveLength(1);
  });

  it('shows the answer as not saved while the reply is still out', async () => {
    const server = fakeServer();
    server.hold = true;
    const router = await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    await goTo(router, '/assessments');
    await showsAttemptAgain(router);
    expect(screen.queryByText('Saved', { exact: true })).toBeNull();
    expect(screen.queryByText(/All answers saved/)).toBeNull();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    await act(async () => server.release());
    expect(await screen.findByText(/All answers saved at/, {}, wait)).toBeVisible();
  });

  it('sends the same save again after a lost reply, even from another page', async () => {
    const server = fakeServer();
    server.lose = 1;
    const router = await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    await goTo(router, '/assessments');
    await waitFor(() => expect(server.saves).toHaveLength(2), wait);
    expect(server.saves[1]).toEqual(server.saves[0]);
    expect(server.revision).toBe(1);
    await showsAttemptAgain(router);
    expect(await screen.findByText(/All answers saved at/, {}, wait)).toBeVisible();
  });

  it('still shows the typed answer when the page cannot load on the way back', async () => {
    const server = fakeServer();
    server.hold = true;
    const router = await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    await goTo(router, '/assessments');
    server.attemptFails = true;
    await goTo(router, attemptPath);
    expect(await screen.findByRole('radio', { name: 'Red' }, wait)).toBeChecked();
    expect(await screen.findByText(/could not refresh this page/i, {}, wait)).toBeVisible();
    expect(screen.queryByText(/All answers saved/)).toBeNull();
    server.attemptFails = false;
    await act(async () => server.release());
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/All answers saved at/, {}, wait)).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
  });

  it('shows a clear conflict when the server moved on while the expert was elsewhere', async () => {
    const server = fakeServer();
    const router = await openAttempt(server);
    // Another tab saved Blue for the first question before this tab's save arrives.
    server.answers = { q1: { type: 'choices', optionIds: ['b'] } };
    server.revision = 1;
    typeRed();
    sendNow();
    await goTo(router, '/assessments');
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    await showsAttemptAgain(router);
    expect(await screen.findByText('Your version: Red', {}, wait)).toBeVisible();
    expect(screen.getByText('Saved version: Blue')).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(screen.queryByText(/All answers saved/)).toBeNull();
  });
});

describe('a session check', () => {
  it('keeps the answer and sends the same save once the check passes (same account, same marker)', async () => {
    const server = fakeServer();
    server.hold = true;
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    fireEvent(window, new Event('focus'));
    await act(async () => server.release());
    server.sessionHold = null;
    finish({ data: { user: account } });
    expect(await screen.findByRole('radio', { name: 'Red' }, wait)).toBeChecked();
    expect(await screen.findByText(/All answers saved at/, {}, wait)).toBeVisible();
    expect(new Set(server.saves.map((save) => save.saveId)).size).toBe(1);
  });

  it('keeps the answer through a check that hides the page, and a reply that comes meanwhile', async () => {
    const server = fakeServer();
    server.hold = true;
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    const gate = document.querySelector('[data-private-page]');
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    // The shell cuts the request short while it checks. That says nothing about the save, which
    // is sent again, unchanged, once the page is back.
    await act(async () => server.release());
    server.hold = false;
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(await screen.findByText(/All answers saved at/, {}, wait)).toBeVisible();
  });

  it('shows a conflict, not a lost answer, when the server answers stale while the page is hidden', async () => {
    const server = fakeServer();
    server.hold = true;
    await openAttempt(server);
    server.answers = { q1: { type: 'choices', optionIds: ['b'] } };
    server.revision = 1;
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await act(async () => server.release());
    server.hold = false;
    server.sessionHold = null;
    finish({ data: { user: account } });
    expect(await screen.findByText('Your version: Red', {}, { timeout: 12_000 })).toBeVisible();
    expect(screen.getByText('Saved version: Blue')).toBeVisible();
    expect(screen.queryByText(/All answers saved/)).toBeNull();
  });

  // The shell cancels the running save when it hides the page, so its late "stale" reply is dropped
  // and the same save stays uncertain. The page sees the end when it is shown again. Another tab
  // has saved first. There is no cutoff here: `ending-notice.test.tsx` covers that timing.
  it('shows the notice when the attempt ended while the page was hidden, with a late stale reply', async () => {
    const server = fakeServer();
    server.hold = true;
    const router = await openAttempt(server);
    server.answers = { q1: { type: 'choices', optionIds: ['b'] } };
    server.revision = 1;
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    const gate = document.querySelector('[data-private-page]');
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    server.submitted = true;
    await act(async () => server.release());
    expect(screen.queryByText(/Some answers you typed in this tab may not be saved/)).toBeNull();
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    // The page moves on to Result, which has its own copy of the notice.
    await waitFor(() => expect(router.state.location.pathname).toBe(`${attemptPath}/result`), wait);
    await waitFor(
      () =>
        expect(
          screen.getByText(/Some answers you typed in this tab may not be saved/),
        ).toBeVisible(),
      wait,
    );
  });

  it('empties the queue when the marker changed, even for the same account', async () => {
    const server = fakeServer();
    server.offline = true;
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    fireEvent(window, new Event('focus'));
    server.offline = false;
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Red' })).not.toBeChecked(), wait);
    const sent = server.saves.length;
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    // The old answer was not moved to the new sign-in, and nothing suggests it was saved.
    expect(server.saves).toHaveLength(sent);
    expect(server.revision).toBe(0);
    expect(screen.queryByText(/All answers saved/)).toBeNull();
  });
});

describe('signing out and signing in', () => {
  async function signOutFromMenu() {
    fireEvent.keyDown(screen.getByRole('button', { name: account.fullName }), {
      key: 'ArrowDown',
    });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  }

  it('asks before signing out with unsaved answers, and lets the expert cancel', async () => {
    const server = fakeServer();
    server.offline = true;
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    const confirm = vi.spyOn(window, 'confirm');
    await signOutFromMenu();
    await screen.findByRole('alertdialog', { name: 'Sign out without saving?' }, wait);
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull(), wait);
    // A browser pop-up would stop the page from noticing that the sign-in ended.
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(server.user).toEqual(account);
  });

  it("never shows one person's unsaved answers to the next person in the same tab", async () => {
    const server = fakeServer();
    server.offline = true;
    const router = await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    await signOutFromMenu();
    await screen.findByRole('alertdialog', { name: 'Sign out without saving?' }, wait);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in' }, wait);
    server.offline = false;
    const sent = server.saves.length;
    fireEvent.change(screen.getByLabelText(/^Email\*$/), { target: { value: other.email } });
    fireEvent.change(screen.getByLabelText(/^Password\*$/), { target: { value: 'demo password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('navigation', {}, wait);
    await goTo(router, attemptPath);
    expect(await screen.findByRole('radio', { name: 'Red' }, wait)).not.toBeChecked();
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(server.saves).toHaveLength(sent);
    expect(server.revision).toBe(0);
  });

  it('signs out at once when the session ends, without asking, and sends nothing more', async () => {
    const server = fakeServer();
    server.offline = true;
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    const confirm = vi.spyOn(window, 'confirm');
    server.user = null;
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    fireEvent(window, new Event('focus'));
    await screen.findByRole('heading', { name: 'Sign in' }, wait);
    expect(confirm).not.toHaveBeenCalled();
    server.offline = false;
    const sent = server.saves.length;
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(server.saves).toHaveLength(sent);
    expect(server.revision).toBe(0);
  });

  it('ignores a reply that arrives after the session ended', async () => {
    const server = fakeServer();
    server.hold = true;
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    server.user = null;
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    fireEvent(window, new Event('focus'));
    await screen.findByRole('heading', { name: 'Sign in' }, wait);
    await act(async () => server.release());
    expect(screen.queryByRole('radio', { name: 'Red' })).toBeNull();
    expect(screen.queryByText(/All answers saved/)).toBeNull();
  });
});

describe('replies that mean the answers must not be kept', () => {
  it.each([
    ['403', { reason: 'wrong_site' as const }],
    ['404', { reason: 'not_found' as const }],
  ])('empties the queue on %s', async (_status, reply) => {
    const server = fakeServer();
    server.refuse = reply;
    await openAttempt(server);
    typeRed();
    sendNow();
    // The queue and the page share one gate: the page is replaced by the refusal, with nothing
    // private left on it.
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Red' })).toBeNull(), wait);
    expect(screen.queryByText('Pick one colour')).toBeNull();
    expect(screen.queryByText('Protocol quiz')).toBeNull();
    expect(screen.getByRole('alert')).toBeVisible();
    const sent = server.saves.length;
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(server.saves).toHaveLength(sent);
  });

  it('never hears a refusal that arrives while the shell has the page hidden, and clears when it is sent again', async () => {
    const server = fakeServer();
    server.hold = true;
    server.refuse = { reason: 'not_found' };
    await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    const gate = document.querySelector('[data-private-page]');
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    // The refusal comes back while the page is hidden. The shell cuts the request short, so the
    // page is never told: it cannot be refused behind the shell's back.
    await act(async () => server.release());
    server.hold = false;
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
    // The same save is sent again once the page is back, and that refusal is heard and clears it.
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Red' })).toBeNull(), {
      timeout: 15_000,
    });
    expect(screen.getByRole('alert')).toBeVisible();
  });

  it('empties the queue on 401, and the shell signs out', async () => {
    const server = fakeServer();
    server.refuse = { reason: 'signed_out' };
    await openAttempt(server);
    typeRed();
    sendNow();
    await screen.findByRole('heading', { name: 'Sign in' }, wait);
    expect(screen.queryByRole('radio', { name: 'Red' })).toBeNull();
  });
});

describe('a refused refresh, in the real shell', () => {
  it.each([
    ['403', { reason: 'wrong_site' as const }],
    ['404', { reason: 'not_found' as const }],
  ])('leaves nothing private on the page after a %s', async (_status, reply) => {
    const server = fakeServer();
    server.timed = true;
    await openAttempt(server);
    expect(screen.getByText('Pick one colour')).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    server.attemptRefuse = reply;
    // Coming back to the window checks a timed attempt for changes.
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByText('Pick one colour')).toBeNull(), wait);
    expect(screen.queryByText('Protocol quiz')).toBeNull();
    expect(screen.queryByText('Read each question.')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    // The queue holding the typed answer is empty too, and nothing more is sent.
    const sent = server.saves.length;
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(server.saves).toHaveLength(sent);
    expect(unloadWarns()).toBe(false);
  });

  // A save is out and good, then the attempt is refused. The late good reply must bring nothing
  // back, send nothing, and Back to the page (while the refusal stands) shows nothing private.
  it.each([
    ['403', { reason: 'wrong_site' as const }],
    ['404', { reason: 'not_found' as const }],
  ])('a late good save reply after a %s brings nothing back', async (_status, reply) => {
    const server = fakeServer();
    server.timed = true;
    server.hold = true;
    const router = await openAttempt(server);
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    server.attemptRefuse = reply;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByText('Pick one colour')).toBeNull(), wait);
    // The good reply to the save that was out comes now.
    await act(async () => server.release());
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByText('Pick one colour')).toBeNull();
    expect(screen.queryByText('Protocol quiz')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    const sent = server.saves.length;
    // Back to the page while it is still refused: the refusal, with nothing private.
    await goTo(router, '/assessments');
    await goTo(router, attemptPath);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByText('Pick one colour')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(server.saves).toHaveLength(sent);
  });

  it('leaves nothing private on the page after a 401, which also signs the person out', async () => {
    const server = fakeServer();
    server.timed = true;
    await openAttempt(server);
    server.attemptRefuse = { reason: 'signed_out' };
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByText('Pick one colour')).toBeNull(), wait);
    expect(screen.queryByText('Protocol quiz')).toBeNull();
  });

  it('loads the page again when the person tries again and the server allows it', async () => {
    const server = fakeServer();
    server.timed = true;
    const router = await openAttempt(server);
    server.attemptRefuse = { reason: 'not_found' };
    fireEvent(window, new Event('focus'));
    // Wait for the refused refresh itself, rather than letting the absence assertion pass
    // immediately before the focus-triggered request has reached the server.
    await screen.findByRole('button', { name: 'Try again' }, wait);
    expect(screen.queryByText('Pick one colour')).toBeNull();
    server.attemptRefuse = null;
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }, wait));
    expect(await screen.findByText('Pick one colour', {}, wait)).toBeVisible();
    expect(router.state.location.pathname).toBe(attemptPath);
  });
});

describe('the first frame a refused page is visible, in the real shell', () => {
  /*
   * What this relies on. The shell keeps private pages inside `<Activity>` and decides in a ref
   * callback, while it commits, whether the gate element is hidden: `element.hidden = covered ||
   * !session.canReveal(revision)` (router.tsx). Layout and ref callbacks run before passive effects,
   * so what the DOM holds at the moment `canReveal` first returns true is the first frame the page
   * can be seen. React renders a page that has been hidden with its pending updates when it is
   * shown, and a store read while rendering (`useSyncExternalStore`) is always current, so a
   * refusal that came in while it was hidden must already be on that frame. Waiting for a later
   * screen would not prove that, because effects would have had time to fix a wrong frame.
   * This does not replace the browser test.
   */
  // The attempt page's queue is wiped here too, and `snap.wiped` alone hides the answers, so this
  // does not show that the render-time read of the gate is needed. The Review test below, which has
  // no queue, does. Also: reading the store while rendering is only enough because the shell shows
  // the page's own committed output again; a page whose children did not change would not re-render.
  it('has no private text on it, even though the gate was refused while the page was hidden', async () => {
    const server = fakeServer();
    const router = await openAttempt(server);
    typeRed();
    const session = router.options.context.session;
    const gate = document.querySelector('[data-private-page]');
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    // While it is hidden the attempt is refused, and the queue holding the typed answer is wiped.
    const scope = session.getSnapshot().scope;
    await act(async () => {
      gateFor(scope, account.id, attemptGateKey(ATTEMPT)).refuse(
        new TRPCClientError('no', {
          cause: new HttpFailure(new Response(null, { status: 404 }), {
            error: {
              message: 'no',
              code: -32004,
              data: { code: 'NOT_FOUND', httpStatus: 404, reason: 'not_found' },
            },
          }),
        }),
      );
      peekQueue(scope, account.id, ATTEMPT)?.queue.wipe();
    });
    const real = session.canReveal.bind(session);
    const frames: string[] = [];
    vi.spyOn(session, 'canReveal').mockImplementation((revision) => {
      const result = real(revision);
      if (result) frames.push(document.querySelector('[data-private-page]')?.textContent ?? '');
      return result;
    });
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame).not.toMatch(/Pick one colour|Protocol quiz|Read each question|Red|Blue/);
    }
  });

  /*
   * Review has no save queue, so nothing here empties the page except the render-time read of the
   * gate in `useLoaded`. The attempt-page test above also has `snap.wiped` (the queue was wiped),
   * which would hide the answers even without that read. Here the private text is real, saved
   * server data: it is shown first, so we know it was on the page, and then it must be gone from
   * the frame the page first becomes visible. Other things that could hide it, none of which run
   * before that frame: the `setState` in `useLoaded`'s refusal effect, `ReviewLoader`'s error
   * branch, and the reload that Try again would make. Only the render-time read can be in time.
   */
  it('has no private answers on the first frame of Review, refused while it was hidden', async () => {
    const server = fakeServer();
    server.revision = 1;
    server.answers = { q1: { type: 'choices', optionIds: ['b'] } };
    network(server.respond);
    const router = open(`${attemptPath}/review`);
    await screen.findByRole('button', { name: 'Submit revision 1' }, wait);
    const session = router.options.context.session;
    const gate = document.querySelector('[data-private-page]');
    // The private text really is on the page before it is hidden.
    expect(gate?.textContent).toMatch(/Blue/);
    expect(gate?.textContent).toMatch(/Protocol quiz/);
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    const scope = session.getSnapshot().scope;
    expect(peekQueue(scope, account.id, ATTEMPT)).toBeUndefined();
    await act(async () => {
      gateFor(scope, account.id, attemptGateKey(ATTEMPT)).refuse(
        new TRPCClientError('no', {
          cause: new HttpFailure(new Response(null, { status: 403 }), {
            error: {
              message: 'no',
              code: -32003,
              data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
            },
          }),
        }),
      );
    });
    const real = session.canReveal.bind(session);
    const frames: string[] = [];
    vi.spyOn(session, 'canReveal').mockImplementation((revision) => {
      const result = real(revision);
      if (result) frames.push(document.querySelector('[data-private-page]')?.textContent ?? '');
      return result;
    });
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    expect(frames.length).toBeGreaterThan(0);
    // The first visible frame is the one that matters: it is checked on its own first.
    expect(frames[0]).not.toMatch(/Protocol quiz|Blue|Submit revision|Your answers/);
    for (const frame of frames) {
      expect(frame).not.toMatch(/Protocol quiz|Blue|Submit revision|Your answers/);
    }
  });
});

/** A session check on the same sign-in hides the page, then shows it again. */
async function hideAndShow(server: ReturnType<typeof fakeServer>) {
  const gate = document.querySelector('[data-private-page]');
  let finish: (reply: Reply) => void = () => undefined;
  server.sessionHold = new Promise<Reply>((resolve) => {
    finish = resolve;
  });
  act(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await waitFor(() => expect(gate).toHaveAttribute('hidden'));
  server.sessionHold = null;
  finish({ data: { user: account } });
  await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
}

describe('a page the shell hides once everything is saved', () => {
  async function saved() {
    typeRed();
    sendNow();
    await screen.findByText(/All answers saved at/, {}, wait);
  }
  const stillWorks = async (server: ReturnType<typeof fakeServer>, revision: number) => {
    expect(screen.queryByText(/Your answers on this page were cleared/)).toBeNull();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Blue' }));
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(revision), wait);
    // The next save starts from the latest revision, not from where the page first loaded.
    expect(server.saves.at(-1)?.baseRevision).toBe(revision);
    expect(await screen.findByText(/All answers saved at/, {}, wait)).toBeVisible();
    expect(server.answers['q1']).toEqual({ type: 'choices', optionIds: ['b'] });
  };

  it('can be used again after it comes back: edit, save, from the latest revision', async () => {
    const server = fakeServer();
    await openAttempt(server);
    await saved();
    await hideAndShow(server);
    await stillWorks(server, 1);
  });

  it('can be hidden before any edit, and then used', async () => {
    const server = fakeServer();
    await openAttempt(server);
    await hideAndShow(server);
    typeRed();
    sendNow();
    await screen.findByText(/All answers saved at/, {}, wait);
    expect(server.revision).toBe(1);
    expect(screen.queryByText(/Your answers on this page were cleared/)).toBeNull();
  });

  it('can be hidden twice', async () => {
    const server = fakeServer();
    await openAttempt(server);
    await saved();
    await hideAndShow(server);
    await hideAndShow(server);
    await stillWorks(server, 1);
  });

  it('can be left for another page and come back to', async () => {
    const server = fakeServer();
    const router = await openAttempt(server);
    await saved();
    await goTo(router, '/assessments');
    await showsAttemptAgain(router);
    await stillWorks(server, 1);
  });
});

describe('a whole change of account, in the real shell', () => {
  /*
   * Account A has the attempt page open and a save on its way. The sign-in marker changes and the
   * next session check returns account B. Then A's reply comes. This runs the real shell, so it
   * covers the page, the queue, the gates and the late reply together. It does not show that any
   * one of the shared checks (the shell's scope change, the page being replaced) is needed.
   */
  it('shows nothing of account A to account B, and sends no further save for A', async () => {
    const server = fakeServer();
    server.hold = true;
    const router = await openAttempt(server);
    const session = router.options.context.session;
    const first = session.getSnapshot().scope;
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves).toHaveLength(1), wait);
    expect(peekQueue(first, account.id, ATTEMPT)).toBeDefined();

    const real = session.canReveal.bind(session);
    // One entry each time the shell lets a page show (a call to `canReveal` that says yes), with the
    // sign-in it was under at that moment. A frame under A's sign-in, from before the change, is A's
    // own page and is allowed: only frames under another sign-in are B's.
    const frames: Array<{ scope: unknown; text: string }> = [];
    vi.spyOn(session, 'canReveal').mockImplementation((revision) => {
      const result = real(revision);
      if (result) {
        frames.push({
          scope: session.getSnapshot().scope,
          text: document.querySelector('[data-private-page]')?.textContent ?? '',
        });
      }
      return result;
    });
    // The marker changes and the next check says the signed-in person is account B.
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    server.user = other;
    // B has no access to A's attempt. (The fake server holds one attempt for everyone, and A's
    // save is already on it, so without this B would be shown A's saved answer by the server.)
    server.attemptRefuse = { reason: 'not_found' };
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(session.getSnapshot().scope).not.toBe(first), wait);

    // A's reply comes now.
    await act(async () => server.release());
    await new Promise((resolve) => setTimeout(resolve, 1_600));

    // Nothing private from A in any frame the shell revealed under B's sign-in, and no answer of A's
    // in the page now. This checks the moments the shell lets a page show. It does not check every
    // update of the page between those moments: that stays a real-browser check.
    const forB = frames.filter((frame) => frame.scope !== first);
    expect(forB.length).toBeGreaterThan(0);
    for (const frame of forB) {
      expect(frame.text).not.toMatch(/Red|Blue|Pick one colour|Protocol quiz/);
    }
    expect(screen.queryByRole('radio', { name: 'Red', checked: true })).toBeNull();
    // A's save is not sent again, and A's queue is gone from the old sign-in.
    expect(server.saves).toHaveLength(1);
    expect(peekQueue(first, account.id, ATTEMPT)).toBeUndefined();
  });

  // The page is covered by a session check, so React has already cleaned up its effects. The check
  // then finds another sign-in. Everything is read while `gone` is still firing, before the shell
  // can show anything new.
  it.each([
    ['another account', other],
    ['a new sign-in on the same account', account],
  ])('empties every store while the page is covered, for %s', async (_name, next) => {
    const server = fakeServer();
    server.offline = true;
    const router = await openAttempt(server);
    const session = router.options.context.session;
    const first = session.getSnapshot().scope;
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    const entry = peekQueue(first, account.id, ATTEMPT)!;
    beginHandIn(first, account.id, ATTEMPT).accepted();
    noteLostAnswers(first, account.id);
    const gate = document.querySelector('[data-private-page]');
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    expect(entry.queue.getSnapshot().answers).not.toEqual({});

    const seen: unknown[] = [];
    first.gone.addEventListener('abort', () => {
      seen.push({
        covered: gate?.hasAttribute('hidden'),
        answers: entry.queue.getSnapshot().answers,
        questions: entry.view.content.items,
        found: peekQueue(first, account.id, ATTEMPT),
        handIn: handInUnsure(first, account.id, ATTEMPT),
        notice: lostNoticeFor(first, account.id).getSnapshot(),
        unloadWarns: unloadWarns(),
      });
    });
    const sent = server.saves.length;
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    server.user = next;
    server.attemptRefuse = { reason: 'not_found' };
    server.sessionHold = null;
    finish({ data: { user: next } });
    await waitFor(() => expect(session.getSnapshot().scope).not.toBe(first), wait);
    expect(seen).toEqual([
      {
        covered: true,
        answers: {},
        questions: [],
        found: undefined,
        handIn: false,
        notice: 0,
        unloadWarns: false,
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(server.saves).toHaveLength(sent);
  });

  // The new sign-in may have no queue for the attempt, or an empty one. This test proves that no
  // old answer is there and nothing more is sent. It does not prove that an empty queue was made.
  it('gives account A a new sign-in with no old answers in a queue, and sends no further save', async () => {
    // The save never reaches the server here, so any answer the new queue held would be A's own
    // unsaved one, carried over, and not something the server returned.
    const server = fakeServer();
    server.offline = true;
    const router = await openAttempt(server);
    const session = router.options.context.session;
    const first = session.getSnapshot().scope;
    typeRed();
    sendNow();
    await waitFor(() => expect(server.saves.length).toBeGreaterThan(0), wait);
    const sent = server.saves.length;
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(session.getSnapshot().scope).not.toBe(first), wait);
    server.offline = false;
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    const second = session.getSnapshot().scope;
    expect(peekQueue(first, account.id, ATTEMPT)).toBeUndefined();
    expect(peekQueue(second, account.id, ATTEMPT)?.queue.getSnapshot().answers ?? {}).toEqual({});
    expect(server.saves).toHaveLength(sent);
    expect(server.revision).toBe(0);
  });
});

/*
 * Every private assessment page, in the real shell. Each one shows real server data, and the shell
 * then hides it. Before it is shown again, either the server refuses access or the sign-in changes.
 * Any new read of the page's data gets no answer, so a fresh reply cannot replace old data and
 * hide a problem. Each time the shell lets the page show, and again after a wait, the whole
 * document is read: the page, its live regions and anything drawn outside it. These tests do not
 * check every update in between, or the browser's own memory. That stays a real-browser check.
 */
describe('every private page, hidden and then shown again, in the real shell', () => {
  const PRIVATE = /Protocol quiz|Pick one colour|Blue|Read each question|Answer every question/;
  const startKey = JSON.stringify({ kind: 'application_step', applicationStepId: STEP });
  const startData = {
    state: { status: 'ready' },
    serverNow: '2026-12-01T10:00:00.000Z',
    assessment: {
      id: STEP,
      title: 'Protocol quiz',
      kind: 'quiz',
      instructions: 'Answer every question.',
      itemCount: 5,
      rules: {
        passScore: 60,
        maxAttempts: 2,
        retakeCooldownHours: null,
        timeLimitSeconds: null,
        resultValidDays: 365,
      },
      timeLimitWithExtraSeconds: null,
      attemptsLeft: 2,
      extraTime: { status: 'none', percent: null },
      currentPass: null,
    },
    latestAttemptId: null,
    applicationId: null,
  };
  const pages = [
    {
      name: 'the attempt',
      path: attemptPath,
      read: 'getAttempt',
      gateKey: attemptGateKey(ATTEMPT),
      data: null,
    },
    {
      name: 'Review',
      path: `${attemptPath}/review`,
      read: 'getAttempt',
      gateKey: attemptGateKey(ATTEMPT),
      data: null,
    },
    {
      name: 'Result',
      path: `${attemptPath}/result`,
      read: 'getResult',
      gateKey: attemptGateKey(ATTEMPT),
      data: resultView({}, { answers: { q1: { type: 'choices', optionIds: ['b'] } } }),
    },
    {
      name: 'Start',
      path: `/assessments/start/step/${STEP}`,
      read: 'getStart',
      gateKey: `start:${startKey}`,
      data: startData,
    },
    {
      name: 'My assessments',
      path: '/assessments',
      read: 'listMine',
      gateKey: 'mine',
      data: minePage({ attempts: [mineAttempt(ATTEMPT, 'Protocol quiz')] }),
    },
  ];
  const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

  /** Opens the page with its private data, then hides it while a session check waits. */
  async function openThenHide(page: (typeof pages)[number]) {
    const server = fakeServer();
    server.revision = 1;
    server.answers = { q1: { type: 'choices', optionIds: ['b'] } };
    const state = { reads: 0, hold: false, changes: 0, late: [] as Array<() => void> };
    const readPath = `assessments.delivery.${page.read}`;
    network(async (path, input) => {
      if (/\.(saveAnswers|submit|start)$/.test(path)) state.changes += 1;
      if (path !== readPath) return server.respond(path, input);
      state.reads += 1;
      const reply: Reply = page.data
        ? { data: page.data }
        : ((await server.respond(path, input)) as Reply);
      if (!state.hold) return reply;
      return new Promise<Reply>((resolve) => state.late.push(() => resolve(reply)));
    });
    const router = open(page.path);
    await waitFor(() => expect(document.body.textContent).toMatch(PRIVATE), wait);
    const session = router.options.context.session;
    const gate = document.querySelector('[data-private-page]');
    let finish: (reply: Reply) => void = () => undefined;
    server.sessionHold = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    // From here on, no read of the page's data is answered until the test releases it.
    state.hold = true;
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFor(() => expect(gate).toHaveAttribute('hidden'));
    return { server, router, session, gate, state, finish };
  }

  /** Records the sign-in and the whole document each time the shell lets a page show. */
  function record(session: Awaited<ReturnType<typeof openThenHide>>['session']) {
    const frames: Array<{ scope: unknown; text: string }> = [];
    const real = session.canReveal.bind(session);
    vi.spyOn(session, 'canReveal').mockImplementation((revision) => {
      const result = real(revision);
      if (result) {
        frames.push({
          scope: session.getSnapshot().scope,
          text: document.body.textContent ?? '',
        });
      }
      return result;
    });
    return frames;
  }

  it.each(pages)('$name, refused while it was hidden, shows and sends nothing', async (page) => {
    const { server, router, session, gate, state, finish } = await openThenHide(page);
    const scope = session.getSnapshot().scope;
    await act(async () => {
      const refused = gateFor(scope, account.id, page.gateKey).refuse(
        new TRPCClientError('no', {
          cause: new HttpFailure(new Response(null, { status: 404 }), {
            error: {
              message: 'no',
              code: -32004,
              data: { code: 'NOT_FOUND', httpStatus: 404, reason: 'not_found' },
            },
          }),
        }),
      );
      expect(refused).toBe(true);
      // A real refusal also clears the attempt's queue (see `useGuard`).
      peekQueue(scope, account.id, ATTEMPT)?.queue.wipe();
    });
    const frames = record(session);
    const reads = state.reads;
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    await pause(300);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame.text).not.toMatch(PRIVATE);
    expect(document.body.textContent).not.toMatch(PRIVATE);
    // It is the same sign-in, and the page itself asks for nothing.
    expect(session.getSnapshot().scope).toBe(scope);
    expect(state.reads).toBe(reads);
    // Leave the page, then go Back. A fresh visit may ask again, but no read is answered.
    // Nothing old may come back.
    await goTo(router, '/');
    act(() => router.history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe(page.path), wait);
    await pause(300);
    expect(document.body.textContent).not.toMatch(PRIVATE);
    expect(state.changes).toBe(0);
  });

  it.each(
    pages.flatMap((page) => [
      { ...page, who: 'another account', user: other },
      { ...page, who: 'a new sign-in on the same account', user: account },
    ]),
  )('$name: $who sees nothing old, even from a late reply', async (page) => {
    const { server, session, gate, state, finish } = await openThenHide(page);
    const first = session.getSnapshot().scope;
    // Show the page again under the first sign-in. It asks for its data, and that reply is late.
    const before = state.reads;
    server.sessionHold = null;
    finish({ data: { user: account } });
    await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
    await waitFor(() => expect(state.reads).toBeGreaterThan(before), wait);
    expect(session.getSnapshot().scope).toBe(first);
    const late = state.late.splice(0);
    expect(late.length).toBeGreaterThan(0);

    const frames = record(session);
    localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
    server.user = page.user;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(session.getSnapshot().scope).not.toBe(first), wait);
    await waitFor(
      () => expect(frames.filter((frame) => frame.scope !== first).length).toBeGreaterThan(0),
      wait,
    );
    // The first sign-in's reply arrives now. The new sign-in's own reads still have no answer.
    await act(async () => {
      for (const release of late) release();
    });
    await pause(300);
    for (const frame of frames.filter(({ scope }) => scope !== first)) {
      expect(frame.text).not.toMatch(PRIVATE);
    }
    expect(document.body.textContent).not.toMatch(PRIVATE);
    expect(peekQueue(first, account.id, ATTEMPT)).toBeUndefined();
    expect(state.changes).toBe(0);
  });

  /** A refusal full of details that are easy to find if anything keeps them. */
  function markedRefusal() {
    const error = new TRPCClientError('marker-message', {
      cause: new HttpFailure(
        new Response(null, {
          status: 403,
          headers: { 'x-request-id': 'marker-request', 'retry-after': '4321' },
        }),
        {
          error: {
            message: 'marker-body',
            code: -32003,
            data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
          },
        },
      ),
    });
    error.stack = 'marker-stack';
    return error;
  }

  it.each([
    { who: 'another account', user: other },
    { who: 'a new sign-in on the same account', user: account },
  ])(
    'a refused gate, with its page covered, is cleared as the sign-in ends: $who',
    async ({ user }) => {
      const review = pages.find((page) => page.name === 'Review')!;
      const { server, session, gate, state, finish } = await openThenHide(review);
      const first = session.getSnapshot().scope!;
      // Shown again, so it asks for its data. That reply is late. Then it is covered again.
      const before = state.reads;
      server.sessionHold = null;
      finish({ data: { user: account } });
      await waitFor(() => expect(gate).not.toHaveAttribute('hidden'), wait);
      await waitFor(() => expect(state.reads).toBeGreaterThan(before), wait);
      const late = state.late.splice(0);
      expect(late.length).toBeGreaterThan(0);
      let finishAgain: (reply: Reply) => void = () => undefined;
      server.sessionHold = new Promise<Reply>((resolve) => {
        finishAgain = resolve;
      });
      act(() => {
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await waitFor(() => expect(gate).toHaveAttribute('hidden'));

      const old = gateFor(first, account.id, review.gateKey);
      act(() => void old.refuse(markedRefusal(), 'hand_in_unclear'));
      const refused = old.getSnapshot();
      // Exactly the fixed reason and note. None of the error is anywhere in it.
      expect(refused).toEqual({
        epoch: expect.any(Number) as number,
        refused: true,
        reason: 'wrong_site',
        note: 'hand_in_unclear',
      });
      expect(JSON.stringify(refused)).not.toMatch(/marker|4321/);

      const frames = record(session);
      const inside: Array<{ covered: boolean; state: unknown }> = [];
      first.gone.addEventListener('abort', () =>
        inside.push({ covered: gate?.hasAttribute('hidden') ?? false, state: old.getSnapshot() }),
      );
      localStorage.setItem(marker, `${crypto.randomUUID()}:settled`);
      server.user = user;
      server.sessionHold = null;
      finishAgain({ data: { user } });
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(first.gone.aborted).toBe(true), wait);
      const closed = { epoch: -1, refused: true, reason: 'signed_out', note: null };
      expect(inside).toEqual([{ covered: true, state: closed }]);
      expect(refused.epoch).not.toBe(closed.epoch);

      await waitFor(() => {
        expect(session.getSnapshot().scope).not.toBe(first);
        expect(frames.some((frame) => frame.scope && frame.scope !== first)).toBe(true);
      }, wait);
      const second = session.getSnapshot().scope!;
      const fresh = gateFor(second, user.id, review.gateKey);
      expect(fresh).not.toBe(old);
      const freshState = fresh.getSnapshot();
      expect(freshState.refused).toBe(false);

      // The first sign-in's data arrives late, and so does another refusal.
      await act(async () => {
        for (const release of late) release();
        expect(old.refuse(markedRefusal(), 'hand_in_refused')).toBe(true);
        old.reopen();
      });
      await pause(300);
      expect(old.getSnapshot()).toEqual(closed);
      expect(fresh.getSnapshot()).toBe(freshState);
      for (const frame of frames.filter(({ scope }) => scope !== first)) {
        expect(frame.text).not.toMatch(PRIVATE);
        expect(frame.text).not.toMatch(/marker|could not confirm/);
      }
      expect(document.body.textContent).not.toMatch(PRIVATE);
      expect(document.body.textContent).not.toMatch(/marker|could not confirm/);
      expect(state.changes).toBe(0);
    },
  );
});

describe('the project Start page, in the real shell', () => {
  // These two tests were written after the page was changed, so they were never seen failing. The
  // page's own test file, `start-project.page.test.tsx`, was run first against the old page.
  const projectPath = `/assessments/start/project/${ATTEMPT}/${ATTEMPT}?consentKind=offer&consentId=${ATTEMPT}`;

  it('says project tests are not available, and sends no assessment request on open, focus or reconnect', async () => {
    const server = fakeServer();
    const paths: string[] = [];
    network((path, input) => {
      paths.push(path);
      return server.respond(path, input);
    });
    open(projectPath);
    expect(await screen.findByText("Project tests aren't available yet.", {}, wait)).toBeVisible();
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(paths.filter((path) => path.startsWith('assessments.'))).toEqual([]);
  });

  it('goes to My assessments, which asks only for the list', async () => {
    const server = fakeServer();
    const paths: string[] = [];
    network((path, input) => {
      paths.push(path);
      return server.respond(path, input);
    });
    open(projectPath);
    fireEvent.click(await screen.findByRole('link', { name: 'Back to My assessments' }, wait));
    await screen.findByRole('heading', { name: 'My assessments', level: 1 }, wait);
    await waitFor(() => expect(paths).toContain('assessments.delivery.listMine'), wait);
    expect(paths.filter((path) => path.startsWith('assessments.'))).toEqual([
      'assessments.delivery.listMine',
    ]);
  });
});

describe('starting the app again after a hand-in whose reply was lost', () => {
  /*
   * This starts a new app, with a new sign-in, in the same test run: nothing is carried over in
   * memory, and nothing was written to browser storage. It is not a true page reload (the test
   * run keeps its JavaScript modules), so a real reload stays a browser check.
   */
  it('uses what the server says, and does not guess', async () => {
    const server = fakeServer();
    server.revision = 1;
    server.answers = { q1: { type: 'choices', optionIds: ['b'] } };
    server.loseSubmit = true;
    network(server.respond);
    const first = open(`${attemptPath}/review`);
    fireEvent.click(await screen.findByRole('button', { name: 'Submit revision 1' }, wait));
    fireEvent.click(await screen.findByRole('button', { name: 'Hand in' }, wait));
    expect(
      await screen.findByText(/could not confirm whether your answers were handed in/i, {}, wait),
    ).toBeVisible();
    cleanup();
    first.options.context.session.getSnapshot().scope.dispose();
    // This looks only for the word "hand" in what the browser stores. It does not show that nothing
    // private is stored: the store is in memory by design, which is a matter for code review.
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toMatch(/hand/i);
    open(`${attemptPath}/review`);
    // The server handed it in, so the new app shows the result, with no guess either way.
    expect(await screen.findByText('Waiting for your result', {}, wait)).toBeVisible();
    expect(screen.queryByText(/may still go through/i)).toBeNull();
    expect(screen.queryByText(/were not handed in/i)).toBeNull();
  });
});
