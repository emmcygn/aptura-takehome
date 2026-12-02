// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App, createAppRouter } from './router';
import { account, network, type Reply } from './test/network';

const ref = 'fake-env-597027fb-1a18-463e-af15-76bfda53137d';
const returnUrl = 'http://localhost:5173/onboarding';

const savedMarker = () =>
  Object.entries(localStorage).find(([key]) => key.includes(':fake-answer:'))?.[1];
const answerIdOf = (value: unknown) => (value as { answerId?: unknown }).answerId;

function openRouter() {
  // The same root as `index.html`. The app's CSS hides everything outside it.
  const root = document.createElement('div');
  root.id = 'root';
  return render(
    <App
      router={createAppRouter(createMemoryHistory({ initialEntries: [`/fake/sign/${ref}`] }))}
    />,
    { container: document.body.appendChild(root) },
  );
}

/** Opens the real page in the real app. Only the API's replies are made up. */
function openPage(html = '<p>Clauses</p>') {
  const server = {
    status: 'sent',
    sent: [] as { path: string; input: unknown }[],
    me: (): Reply | Promise<Reply> => ({ data: { user: account } }),
    read: (): Reply => ({
      data: { status: server.status, html, signerName: account.fullName, returnUrl },
    }),
    /** Holds up every read of the agreement and its status while it's set. */
    hold: undefined as Promise<void> | undefined,
    answer: (): Reply | Promise<Reply> => {
      server.status = 'declined';
      return { data: { status: server.status, returnUrl } };
    },
  };
  network((path, input) => {
    if (path === 'auth.me') return server.me();
    if (path === 'fakeProviders.esign.get') return server.hold?.then(server.read) ?? server.read();
    if (path === 'fakeProviders.esign.status') {
      const result = () => {
        const reply = server.read();
        return 'data' in reply ? { data: { status: server.status, returnUrl } } : reply;
      };
      return server.hold?.then(result) ?? result();
    }
    server.sent.push({ path, input });
    return server.answer();
  });
  return { server, page: openRouter() };
}

/** Both kinds of agreement have a Decline button. */
const PAGES = [
  ['an agreement that can be signed', '<p>Clauses</p>'],
  ['an agreement with no text', ''],
] as const;

const declineButton = () => screen.findByRole('button', { name: 'Decline demo contract' });

async function askToDecline() {
  const button = await declineButton();
  // A real click focuses it first, and focus goes back there when the warning closes.
  button.focus();
  fireEvent.click(button);
  const warning = await screen.findByRole('alertdialog');
  return { warning, confirm: within(warning).getByRole('button', { name: 'Decline' }) };
}

const expectClosed = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

describe.each(PAGES)('declining %s', (_name, html) => {
  it('warns first, and Cancel or Escape sends nothing', async () => {
    const { server } = openPage(html);
    for (const close of ['Cancel', 'Escape'] as const) {
      const { warning } = await askToDecline();
      const dialog = within(warning);
      expect(dialog.getByText(/all your applications/)).toBeVisible();
      expect(dialog.getByText(/contact us to reopen it/)).toBeVisible();
      // The safe choice has focus.
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      await waitFor(() => expect(cancel).toHaveFocus());
      if (close === 'Cancel') fireEvent.click(cancel);
      else fireEvent.keyDown(cancel, { key: 'Escape' });
      await expectClosed();
      await waitFor(async () => expect(await declineButton()).toHaveFocus());
      expect(server.sent).toEqual([]);
      expect(savedMarker()).toBeUndefined();
    }
  });

  it('sends it once, even after a double click', async () => {
    const { server } = openPage(html);
    const { confirm } = await askToDecline();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(
      await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
    ).toBeVisible();
    await expectClosed();
    expect(server.sent.map(({ path }) => path)).toEqual(['fakeProviders.esign.decline']);
  });
});

it('a double click on Decline opens one warning and sends nothing', async () => {
  const { server } = openPage();
  const button = await declineButton();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findAllByRole('alertdialog')).toHaveLength(1);
  expect(server.sent).toEqual([]);
});

it('has no Cancel while an answer is being saved, so it can’t look undone', async () => {
  const { server } = openPage();
  let reply!: (value: Reply) => void;
  server.answer = () => new Promise<Reply>((resolve) => (reply = resolve));
  const { confirm } = await askToDecline();
  fireEvent.click(confirm);
  await waitFor(() => expect(server.sent).toHaveLength(1));
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  expect(screen.getByText('Saving your answer…')).toBeVisible();
  server.status = 'declined';
  await act(async () => reply({ data: { status: 'declined', returnUrl } }));
  expect(
    await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
  ).toBeVisible();
});

it('after an uncertain reply and a reload, tries the same answer again without asking', async () => {
  const { server, page } = openPage();
  server.answer = () => {
    throw new TypeError('lost reply');
  };
  const { confirm } = await askToDecline();
  fireEvent.click(confirm);
  expect(await screen.findByText(/You can’t switch to a different answer now/)).toBeVisible();
  const marker = savedMarker();
  expect(marker).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Decline demo contract' })).toBeNull();
  page.unmount();

  openRouter();
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(savedMarker()).toBe(marker);
  server.answer = () => {
    server.status = 'declined';
    return { data: { status: 'declined', returnUrl } };
  };
  fireEvent.click(retry);
  expect(
    await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
  ).toBeVisible();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(server.sent.map(({ path }) => path)).toEqual([
    'fakeProviders.esign.decline',
    'fakeProviders.esign.decline',
  ]);
  expect(answerIdOf(server.sent[0]?.input)).toEqual(expect.any(String));
  expect(answerIdOf(server.sent[1]?.input)).toBe(answerIdOf(server.sent[0]?.input));
});

describe('while the warning is open', () => {
  /** Another tab saved something, so this one checks the result. */
  const otherTab = () =>
    act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: null })));

  it('closes if another tab has answered, and sends nothing', async () => {
    const { server } = openPage();
    const { confirm } = await askToDecline();
    server.status = 'signed';
    await otherTab();
    expect(
      await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
    ).toBeVisible();
    await expectClosed();
    fireEvent.click(confirm);
    expect(server.sent).toEqual([]);
  });

  it('closes if access to the agreement ends, and sends nothing', async () => {
    const { server } = openPage();
    const { confirm } = await askToDecline();
    server.read = () => ({ status: 404, reason: 'not_found' });
    await otherTab();
    await expectClosed();
    fireEvent.click(confirm);
    expect(server.sent).toEqual([]);
    expect(screen.queryByText('Clauses')).toBeNull();
  });

  it.each(['they sign out', 'another account signs in'] as const)(
    'closes if %s, and sends nothing',
    async (change) => {
      const { server } = openPage();
      const { confirm } = await askToDecline();
      server.me = () => ({
        data: { user: change === 'they sign out' ? null : { ...account, id: 'other-account' } },
      });
      await act(async () => void window.dispatchEvent(new Event('focus')));
      await expectClosed();
      await waitFor(() => expect(confirm).not.toBeInTheDocument());
      fireEvent.click(confirm);
      expect(server.sent).toEqual([]);
    },
  );

  it('can’t be confirmed during a status check, but works after it', async () => {
    const { server } = openPage();
    const { warning, confirm } = await askToDecline();
    let finishCheck!: () => void;
    server.hold = new Promise((resolve) => (finishCheck = resolve));
    await otherTab();
    // This also checks the session, which covers the page for a moment.
    await waitFor(() => expect(document.body).not.toHaveAttribute('data-private-covered'));
    await waitFor(() => expect(declineButtonBehind()).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(confirm);
    expect(await within(warning).findByText(/Wait a moment/)).toBeVisible();
    expect(server.sent).toEqual([]);
    expect(savedMarker()).toBeUndefined();

    server.hold = undefined;
    await act(async () => finishCheck());
    await waitFor(() => expect(declineButtonBehind()).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(within(warning).getByRole('button', { name: 'Decline' }));
    expect(
      await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
    ).toBeVisible();
    expect(server.sent).toHaveLength(1);
  });

  /** An open warning hides the rest of the page from screen readers. */
  const declineButtonBehind = () =>
    screen.getByRole('button', { name: 'Decline demo contract', hidden: true });

  /** The app covers private pages when the browser suspends this one. */
  async function cover() {
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    expect(document.body).toHaveAttribute('data-private-covered');
  }

  /** The browser shows the page again, and the same account is still signed in. */
  async function uncover() {
    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    await act(async () => void window.dispatchEvent(restored));
    await waitFor(() => expect(document.body).not.toHaveAttribute('data-private-covered'));
  }

  // jsdom doesn't load `session.css`, so this only checks that its rule matches.
  // A real browser must check that the warning is hidden and can't be used.
  it('is matched by the CSS that hides it, and still works for the same session', async () => {
    const { server } = openPage();
    const { warning, confirm } = await askToDecline();
    await cover();
    expect(warning.closest('#root')).toBeNull();
    expect(warning.closest('body[data-private-covered] > :not(#root)')).not.toBeNull();

    await uncover();
    expect(confirm).toBeInTheDocument();
    await waitFor(() => expect(declineButtonBehind()).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(confirm);
    expect(
      await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
    ).toBeVisible();
    expect(server.sent.map(({ path }) => path)).toEqual(['fakeProviders.esign.decline']);
  });

  it('sends and saves nothing if confirmed while covered, even once uncovered', async () => {
    const { server } = openPage();
    const { confirm } = await askToDecline();
    await cover();
    fireEvent.click(confirm);
    // Long enough for the answer to be saved here and sent.
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await settle();
    expect(server.sent).toEqual([]);
    expect(savedMarker()).toBeUndefined();

    await uncover();
    await settle();
    expect(server.sent).toEqual([]);
    expect(server.status).toBe('sent');
    expect(savedMarker()).toBeUndefined();
    await expectClosed();

    // They can still ask again, and that sends one answer.
    fireEvent.click((await askToDecline()).confirm);
    expect(
      await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
    ).toBeVisible();
    expect(server.sent).toHaveLength(1);
  });
});
