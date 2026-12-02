// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from './router';
import { SITE } from './site';
import { account, network, type Reply } from './test/network';
import { hasUnsavedWork, registerUnsavedWork } from './unsaved-work';

const confirm = vi.fn<(message?: string) => boolean>();

beforeEach(() => {
  confirm.mockReset();
  confirm.mockReturnValue(true);
  vi.stubGlobal('confirm', confirm);
});

// The browser's own question stops the page from clearing private data.
afterEach(() => expect(confirm).not.toHaveBeenCalled());

describe('unsaved work', () => {
  it('is found only while a registered check says so', () => {
    const { signal: gone } = new AbortController();
    expect(hasUnsavedWork(gone)).toBe(false);
    const removals = [false, true, true].map((value) => registerUnsavedWork(gone, () => value));
    expect(hasUnsavedWork(gone)).toBe(true);
    for (const remove of removals) remove();
    expect(hasUnsavedWork(gone)).toBe(false);
  });

  it('removes only its own registration, even for the same check and when removed twice', () => {
    const { signal: gone } = new AbortController();
    const check = () => true;
    const removeOld = registerUnsavedWork(gone, check);
    removeOld();
    const removeNew = registerUnsavedWork(gone, check);
    removeOld();
    expect(hasUnsavedWork(gone)).toBe(true);
    removeNew();
    expect(hasUnsavedWork(gone)).toBe(false);
  });

  it('never checks another scope, or one that has gone', () => {
    const old = new AbortController();
    const current = new AbortController();
    const check = vi.fn(() => true);
    registerUnsavedWork(old.signal, check);
    expect(hasUnsavedWork(current.signal)).toBe(false);

    old.abort();
    expect(hasUnsavedWork(old.signal)).toBe(false);
    registerUnsavedWork(old.signal, check)();
    expect(hasUnsavedWork(old.signal)).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it('ignores the answer if a check ends its own scope', () => {
    const scope = new AbortController();
    registerUnsavedWork(scope.signal, () => {
      scope.abort();
      return true;
    });
    expect(hasUnsavedWork(scope.signal)).toBe(false);
  });

  it('stops listening to the scope once a check is removed', () => {
    const { signal: gone } = new AbortController();
    const added = vi.spyOn(gone, 'addEventListener');
    const removed = vi.spyOn(gone, 'removeEventListener');
    registerUnsavedWork(gone, () => true)();
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls[0]?.[1]);
  });

  it('treats a failed check as saved, and logs nothing private', () => {
    const { signal: gone } = new AbortController();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    registerUnsavedWork(gone, () => {
      throw new Error('A private answer');
    });
    expect(hasUnsavedWork(gone)).toBe(false);
    expect(log.mock.calls).toEqual([['An unsaved work check failed']]);

    // Another check still gets its say.
    registerUnsavedWork(gone, () => true);
    expect(hasUnsavedWork(gone)).toBe(true);
  });

  it('skips a check that an earlier check removed, but still runs the others', () => {
    const { signal: gone } = new AbortController();
    const removed = vi.fn(() => true);
    const last = vi.fn(() => false);
    const removers: (() => void)[] = [];
    const removeSelf: () => void = registerUnsavedWork(gone, () => {
      removeSelf();
      for (const remove of removers) remove();
      return false;
    });
    removers.push(registerUnsavedWork(gone, removed));
    registerUnsavedWork(gone, last);

    expect(hasUnsavedWork(gone)).toBe(false);
    expect(removed).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledTimes(1);
  });
});

describe('signing out in the real shell', () => {
  const title = { name: 'Opportunities', level: 1 } as const;
  const question = { name: 'Sign out without saving?' } as const;
  const changedMessage =
    'Your session changed. Choose Sign out again if you still want to sign out.';
  const failedMessage = /could not confirm you signed out/;

  async function open(
    reply: (path: string) => Reply | Promise<Reply> | undefined = () => undefined,
  ) {
    let user: typeof account | null = account;
    const fetch = network((path) => {
      const special = reply(path);
      if (special) return special;
      if (path === 'auth.signOut') {
        user = null;
        return { data: { ok: true } };
      }
      return { data: { user } };
    });
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/opportunities'] }));
    render(<App router={router} />, { onCaughtError: () => undefined });
    await screen.findByRole('heading', title);
    const { session } = router.options.context;
    const signOut = vi.spyOn(session, 'signOut');
    const requests = (name: string) =>
      fetch.mock.calls.filter(([url]) => String(url).includes(name)).length;
    return {
      router,
      session,
      scope: session.getSnapshot().scope,
      signOut,
      signOuts: () => requests('/auth.signOut'),
    };
  }

  const menuButton = (name = account.fullName) => screen.getByRole('button', { name });
  async function chooseSignOut(click: 'click' | 'dblClick' = 'click', name = account.fullName) {
    const user = userEvent.setup();
    await user.click(menuButton(name));
    await user[click](await screen.findByRole('menuitem', { name: 'Sign out' }));
  }
  const findQuestion = () => screen.findByRole('alertdialog', question);

  const changedAccount = {
    ...account,
    id: 'ab0f0a5a-6a1f-4d6c-9c1b-1f4f0a3b7c52',
    fullName: 'Morgan Example',
  };
  const signIns = [
    ['the same account', account],
    ['another account', changedAccount],
  ] as const;
  const newMarker = () =>
    localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:settled`);

  it('changes nothing and puts focus back when the person stays', async () => {
    const { router, session, scope, signOut } = await open();
    const remove = registerUnsavedWork(scope.gone, () => true);

    await chooseSignOut();
    const dialog = await findQuestion();
    expect(dialog).toHaveTextContent('You have unsaved changes. Signing out will lose them.');
    expect(signOut).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stay signed in' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(signOut).not.toHaveBeenCalled();
    expect(session.getSnapshot().scope).toBe(scope);
    expect(scope.gone.aborted).toBe(false);
    expect(router.state.location.pathname).toBe('/opportunities');
    expect(screen.getByRole('heading', title)).toBeVisible();
    // Sign out is only in the open menu, so focus goes to the button that opens it.
    await waitFor(() => expect(menuButton()).toHaveFocus());

    // They can choose it again.
    await chooseSignOut();
    expect(await findQuestion()).toBeVisible();
    remove();
  });

  it('asks once on a double click, and signs out once after they confirm twice', async () => {
    const { scope, signOut, signOuts } = await open();
    registerUnsavedWork(scope.gone, () => true);
    await chooseSignOut('dblClick');
    const dialog = await findQuestion();
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    expect(signOut).not.toHaveBeenCalled();

    await userEvent.dblClick(within(dialog).getByRole('button', { name: 'Sign out' }));

    await screen.findByRole('heading', { name: 'Sign in' });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOuts()).toBe(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each(signIns)(
    'clears everything before any answer when the sign-in changes to %s',
    async (_name, nextUser) => {
      let changed = false;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { session, scope, signOut } = await open((path) =>
        path === 'auth.me' && changed ? held.then(() => ({ data: { user: nextUser } })) : undefined,
      );
      const check = vi.fn(() => true);
      registerUnsavedWork(scope.gone, check);
      await chooseSignOut();
      const oldAnswer = within(await findQuestion()).getByRole('button', { name: 'Sign out' });
      check.mockClear();

      changed = true;
      newMarker();
      // Another tab's change arrives while the question is still open.
      act(() => {
        window.dispatchEvent(new StorageEvent('storage', { key: `aptura:${SITE}:session-change` }));
      });

      expect(scope.gone.aborted).toBe(true);
      expect(session.getSnapshot().state).toBe('checking');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(screen.queryByRole('heading', title)).toBeNull();
      fireEvent.click(oldAnswer);

      await act(async () => {
        release();
        await held;
      });
      expect(await screen.findByRole('button', { name: nextUser.fullName })).toBeVisible();
      fireEvent.click(oldAnswer);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(signOut).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
      expect(session.getSnapshot().account?.user.id).toBe(nextUser.id);
    },
  );

  it.each([
    [401, 'signed_out'],
    [409, 'session_changed'],
    [409, 'expert_erased'],
  ] as const)('closes the question straight away for a %i %s reply', async (status, reason) => {
    const { scope, signOut } = await open((path) =>
      path === 'files.confirmUpload' ? { status, reason } : undefined,
    );
    const check = vi.fn(() => true);
    registerUnsavedWork(scope.gone, check);
    await chooseSignOut();
    const oldAnswer = within(await findQuestion()).getByRole('button', { name: 'Sign out' });
    check.mockClear();

    await act(async () => {
      await expect(scope.rpc.files.confirmUpload.mutate({ fileId: 'demo' })).rejects.toThrow();
    });

    expect(scope.gone.aborted).toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(oldAnswer);
    expect(signOut).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it('lets a slow account check finish while the question is open', async () => {
    let slow = false;
    let started = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { session, scope, signOut } = await open((path) => {
      if (path !== 'auth.me' || !slow) return undefined;
      started += 1;
      return held.then(() => ({ data: { user: account } }));
    });
    registerUnsavedWork(scope.gone, () => true);
    slow = true;
    let finished = false;
    const checked = Promise.resolve(session.check()).then(() => {
      finished = true;
    });
    await waitFor(() => expect(started).toBe(1));
    await chooseSignOut();
    await findQuestion();
    expect(finished).toBe(false);

    // The check holds the lock that other tabs need. Nobody has answered yet.
    await act(async () => {
      release();
      await checked;
    });
    // Another check needs the same lock, so it can only finish if that one let go.
    await act(async () => {
      await session.check();
    });
    expect(started).toBe(2);

    expect(await findQuestion()).toBeVisible();
    expect(session.getSnapshot()).toMatchObject({ state: 'ready', scope });
    expect(signOut).not.toHaveBeenCalled();
  });

  /**
   * The sign-in changes just before the click reaches React. The account check
   * then stays slow until `release`, so there's a scope with no account first.
   */
  async function openWithChange(nextUser: typeof account) {
    let changed = false;
    let signedOut = false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = await open((path) => {
      if (path === 'auth.signOut') signedOut = true;
      if (path !== 'auth.me' || !changed || signedOut) return undefined;
      return held.then(() => ({ data: { user: nextUser } }));
    });
    const changeBeforeClick = () =>
      document.addEventListener(
        'click',
        () => {
          changed = true;
          newMarker();
          void app.session.check();
        },
        { capture: true, once: true },
      );
    const finishCheck = () =>
      act(async () => {
        release();
        await held;
      });
    return { ...app, changeBeforeClick, finishCheck };
  }

  it.each(signIns)(
    'explains why an old menu click did nothing after a slow change to %s',
    async (_name, nextUser) => {
      const { session, scope, signOut, signOuts, changeBeforeClick, finishCheck } =
        await openWithChange(nextUser);
      const check = vi.fn(() => true);
      registerUnsavedWork(scope.gone, check);
      await userEvent.click(menuButton());
      const item = await screen.findByRole('menuitem', { name: 'Sign out' });
      changeBeforeClick();
      fireEvent.click(item);
      // The menu runs its action after it closes.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(session.getSnapshot().scope).not.toBe(scope);
      expect(session.getSnapshot().account).toBeUndefined();
      expect(screen.queryByText(changedMessage)).toBeNull();
      await finishCheck();

      expect(await screen.findByRole('button', { name: nextUser.fullName })).toBeVisible();
      expect(await screen.findByText(changedMessage)).toBeVisible();
      expect(check).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(signOut).not.toHaveBeenCalled();
      expect(screen.queryByText(failedMessage)).toBeNull();

      // Choosing it again clears the message, even if they then stay.
      const remove = registerUnsavedWork(session.getSnapshot().scope.gone, () => true);
      await chooseSignOut('click', nextUser.fullName);
      const stay = within(await findQuestion()).getByRole('button', { name: 'Stay signed in' });
      await userEvent.click(stay);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.queryByText(changedMessage)).toBeNull();

      // The new menu really does sign out.
      remove();
      await chooseSignOut('click', nextUser.fullName);
      await screen.findByRole('heading', { name: 'Sign in' });
      expect(signOuts()).toBe(1);
    },
  );

  it.each(signIns)(
    'ignores an answer, and says so, if the sign-in changes in the same click to %s',
    async (_name, nextUser) => {
      const { session, scope, signOut, changeBeforeClick, finishCheck } =
        await openWithChange(nextUser);
      registerUnsavedWork(scope.gone, () => true);
      await chooseSignOut();
      const answer = within(await findQuestion()).getByRole('button', { name: 'Sign out' });
      let attached = false;
      changeBeforeClick();
      document.addEventListener('click', () => (attached = answer.isConnected), {
        capture: true,
        once: true,
      });
      fireEvent.click(answer);

      expect(attached).toBe(true);
      expect(session.getSnapshot().scope).not.toBe(scope);
      await finishCheck();
      expect(await screen.findByRole('button', { name: nextUser.fullName })).toBeVisible();
      expect(await screen.findByText(changedMessage)).toBeVisible();
      expect(signOut).not.toHaveBeenCalled();
    },
  );

  it('drops the message if that sign-in changes too', async () => {
    const { session, changeBeforeClick, finishCheck } = await openWithChange(account);
    await userEvent.click(menuButton());
    const item = await screen.findByRole('menuitem', { name: 'Sign out' });
    changeBeforeClick();
    fireEvent.click(item);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await finishCheck();
    expect(await screen.findByText(changedMessage)).toBeVisible();

    const messageScope = session.getSnapshot().scope;
    newMarker();
    await act(async () => {
      await session.check();
    });
    expect(session.getSnapshot().scope).not.toBe(messageScope);
    expect(await screen.findByRole('heading', title)).toBeVisible();
    expect(screen.queryByText(changedMessage)).toBeNull();
  });

  it('closes the question at once when a confirmed sign-out has to wait', async () => {
    let slow = false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const { session, scope, signOut, signOuts } = await open((path) => {
      if (path !== 'auth.me' || !slow) return undefined;
      started += 1;
      return held.then(() => ({ data: { user: account } }));
    });
    registerUnsavedWork(scope.gone, () => true);
    await chooseSignOut();
    const answer = within(await findQuestion()).getByRole('button', { name: 'Sign out' });
    slow = true;
    const checked = session.check();
    await waitFor(() => expect(started).toBe(1));

    await userEvent.dblClick(answer);

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('Signing out…')).toBeVisible();
    expect(signOuts()).toBe(0);
    slow = false;
    await act(async () => {
      release();
      await checked;
    });
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOuts()).toBe(1);
    expect(screen.queryByText(failedMessage)).toBeNull();
  });

  it('brings the same question back after the same sign-in is covered', async () => {
    let slow = false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { session, scope, signOut } = await open((path) =>
      path === 'auth.me' && slow ? held.then(() => ({ data: { user: account } })) : undefined,
    );
    registerUnsavedWork(scope.gone, () => true);
    await chooseSignOut();
    await findQuestion();

    slow = true;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: `aptura:${SITE}:session-change` }));
    });
    expect(session.getSnapshot()).toMatchObject({ state: 'checking', scope });
    // The stylesheet uses this to hide dialogs as well as the page.
    expect(document.body).toHaveAttribute('data-private-covered');
    await act(async () => {
      release();
      await held;
    });

    await waitFor(() => expect(session.getSnapshot()).toMatchObject({ state: 'ready', scope }));
    expect(document.body).not.toHaveAttribute('data-private-covered');
    const dialog = await findQuestion();
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stay signed in' }));
    await waitFor(() => expect(menuButton()).toHaveFocus());
    expect(signOut).not.toHaveBeenCalled();
  });

  it('closes the question when the person goes to another page', async () => {
    const { router, scope, signOut } = await open();
    await act(() => router.navigate({ to: '/applications' }));
    registerUnsavedWork(scope.gone, () => true);
    await chooseSignOut();
    await findQuestion();
    act(() => router.history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe('/opportunities'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // Known issue: the closing dialog moves focus here from the new page's heading.
    await waitFor(() => expect(menuButton()).toHaveFocus());

    // Going forward again doesn't bring it back.
    act(() => router.history.forward());
    await waitFor(() => expect(router.state.location.pathname).toBe('/applications'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(signOut).not.toHaveBeenCalled();
  });

  it("never shows one account's sign-out error to the next account", async () => {
    let user = account;
    let slow = false;
    const held = new Promise<never>(() => undefined);
    const { session, signOut } = await open((path) => {
      if (path !== 'auth.me') return undefined;
      return slow ? held : { data: { user } };
    });
    signOut.mockRejectedValueOnce(new Error('A private detail'));
    await chooseSignOut();
    expect(await screen.findByText(failedMessage)).toBeVisible();

    user = changedAccount;
    newMarker();
    await act(async () => {
      await session.check();
    });
    expect(await screen.findByRole('button', { name: changedAccount.fullName })).toBeVisible();
    expect(screen.queryByText(failedMessage)).toBeNull();

    slow = true;
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: `aptura:${SITE}:session-change` }));
    });
    expect(session.getSnapshot().state).toBe('checking');
    expect(screen.queryByText(failedMessage)).toBeNull();
  });

  it.each(signIns)(
    'sends no sign-out if only the marker changed during the question, for %s',
    async (_name, nextUser) => {
      let changed = false;
      const { session, scope, signOuts } = await open((path) =>
        path === 'auth.me' && changed ? { data: { user: nextUser } } : undefined,
      );
      registerUnsavedWork(scope.gone, () => true);
      await chooseSignOut();
      const dialog = await findQuestion();
      changed = true;
      newMarker();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));

      await waitFor(() => expect(session.getSnapshot().scope).not.toBe(scope));
      expect(await screen.findByRole('button', { name: nextUser.fullName })).toBeVisible();
      expect(signOuts()).toBe(0);
      expect(session.getSnapshot().account?.user.id).toBe(nextUser.id);
    },
  );

  it.each([
    ['nothing is registered', undefined],
    ['everything is saved', () => false],
    [
      'the check fails',
      () => {
        throw new Error('A private answer');
      },
    ],
  ])('signs out without asking when %s', async (_name, check) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { scope, signOuts } = await open();
    if (check) registerUnsavedWork(scope.gone, check);
    await chooseSignOut();
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(signOuts()).toBe(1);
  });

  it('never runs an old check when a new account signs out', async () => {
    let switched = false;
    let signedOut = false;
    const { session, scope } = await open((path) => {
      if (path === 'auth.signOut') signedOut = true;
      return path === 'auth.me' && switched && !signedOut
        ? { data: { user: changedAccount } }
        : undefined;
    });
    const check = vi.fn(() => true);
    registerUnsavedWork(scope.gone, check);
    switched = true;
    await act(() => session.check());
    await screen.findByRole('button', { name: changedAccount.fullName });

    await chooseSignOut('click', changedAccount.fullName);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(check).not.toHaveBeenCalled();
  });

  it('never runs a check on the screen that finishes signing out', async () => {
    const check = vi.fn(() => true);
    localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:signing-out`);
    let user: typeof account | null = account;
    network((path) => {
      if (path !== 'auth.signOut') return { data: { user } };
      user = null;
      return { data: { ok: true } };
    });
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/opportunities'] }));
    render(<App router={router} />, { onCaughtError: () => undefined });
    const finish = await screen.findByRole('button', { name: 'Finish signing out' });
    registerUnsavedWork(router.options.context.session.getSnapshot().scope.gone, check);
    await userEvent.click(finish);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(check).not.toHaveBeenCalled();
  });
});
