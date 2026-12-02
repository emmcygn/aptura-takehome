// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App, createAppRouter } from './router';
import { account, network, type Reply } from './test/network';

const ref = 'fake-idv-3aadfb1c-cd2e-424d-9848-02db046c8de0';
const returnUrl = 'http://localhost:5173/onboarding';

const savedMarker = () =>
  Object.entries(localStorage).find(([key]) => key.includes(':fake-answer:'))?.[1];

function openRouter() {
  // The same root as `index.html`. The app's CSS hides everything outside it.
  const root = document.createElement('div');
  root.id = 'root';
  return render(
    <App
      router={createAppRouter(createMemoryHistory({ initialEntries: [`/fake/identity/${ref}`] }))}
    />,
    { container: document.body.appendChild(root) },
  );
}

/** Opens the real page in the real app. Only the API's replies are made up. */
function openPage() {
  const server = {
    status: 'pending',
    sent: [] as { path: string; input: unknown }[],
    read: (): Reply => ({ data: { status: server.status, returnUrl } }),
    /** Holds up every read of the check while it's set. */
    hold: undefined as Promise<void> | undefined,
    answer: (input: unknown): Reply | Promise<Reply> => {
      server.status = (input as { outcome: string }).outcome;
      return { data: { status: server.status, returnUrl } };
    },
  };
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.identity.get' || path === 'fakeProviders.identity.status') {
      return server.hold?.then(server.read) ?? server.read();
    }
    server.sent.push({ path, input });
    return server.answer(input);
  });
  return { server, page: openRouter() };
}

const failButton = () => screen.findByRole('button', { name: 'Fail identity check' });
/** An open warning hides the rest of the page from screen readers. */
const failButtonBehind = () =>
  screen.getByRole('button', { name: 'Fail identity check', hidden: true });

async function askToFail() {
  const button = await failButton();
  // A real click focuses it first, and focus goes back there when the warning closes.
  button.focus();
  fireEvent.click(button);
  const warning = await screen.findByRole('alertdialog');
  return { warning, confirm: within(warning).getByRole('button', { name: 'Fail check' }) };
}

const expectClosed = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

describe('failing the identity check', () => {
  it('warns first, and Cancel or Escape sends nothing', async () => {
    const { server } = openPage();
    expect(await screen.findByRole('note', { name: 'Practice provider' })).toHaveTextContent(
      'In production, Stripe Identity asks for a photo ID and a selfie.',
    );
    for (const close of ['Cancel', 'Escape'] as const) {
      const { warning } = await askToFail();
      const dialog = within(warning);
      expect(dialog.getByText(/final answer/)).toBeVisible();
      expect(dialog.getByText(/can’t be reopened/)).toBeVisible();
      // The safe choice has focus.
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      await waitFor(() => expect(cancel).toHaveFocus());
      if (close === 'Cancel') fireEvent.click(cancel);
      else fireEvent.keyDown(cancel, { key: 'Escape' });
      await expectClosed();
      await waitFor(async () => expect(await failButton()).toHaveFocus());
      expect(server.sent).toEqual([]);
      expect(savedMarker()).toBeUndefined();
    }
  });

  it('sends it once, even after a double click', async () => {
    const { server } = openPage();
    const { confirm } = await askToFail();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText('Identity check failed (demo).')).toBeVisible();
    await expectClosed();
    expect(server.sent).toEqual([
      {
        path: 'fakeProviders.identity.resolve',
        input: expect.objectContaining({ ref, outcome: 'rejected' }),
      },
    ]);
  });

  it('a double click on Fail opens one warning and sends nothing', async () => {
    const { server } = openPage();
    const button = await failButton();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findAllByRole('alertdialog')).toHaveLength(1);
    expect(server.sent).toEqual([]);
  });

  it('still approves in one click', async () => {
    const { server } = openPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    expect(await screen.findByText('Identity check approved (demo).')).toBeVisible();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(server.sent).toHaveLength(1);
  });
});

describe('while the warning is open', () => {
  /** Another tab saved something, so this one checks the result. */
  const otherTab = () =>
    act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: null })));

  it('closes if another tab has answered, and sends nothing', async () => {
    const { server } = openPage();
    const { confirm } = await askToFail();
    server.status = 'approved';
    await otherTab();
    expect(await screen.findByText('Identity check approved (demo).')).toBeVisible();
    await expectClosed();
    fireEvent.click(confirm);
    expect(server.sent).toEqual([]);
  });

  it('can’t be confirmed during a status check, but works after it', async () => {
    const { server } = openPage();
    const { warning, confirm } = await askToFail();
    let finishCheck!: () => void;
    server.hold = new Promise((resolve) => (finishCheck = resolve));
    await otherTab();
    await waitFor(() => expect(document.body).not.toHaveAttribute('data-private-covered'));
    await waitFor(() => expect(failButtonBehind()).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(confirm);
    expect(await within(warning).findByText(/Wait a moment/)).toBeVisible();
    expect(server.sent).toEqual([]);
    expect(savedMarker()).toBeUndefined();

    server.hold = undefined;
    await act(async () => finishCheck());
    await waitFor(() => expect(failButtonBehind()).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(within(warning).getByRole('button', { name: 'Fail check' }));
    expect(await screen.findByText('Identity check failed (demo).')).toBeVisible();
    expect(server.sent).toHaveLength(1);
  });
});
