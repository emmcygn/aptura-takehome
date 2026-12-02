// @vitest-environment jsdom
/*
 * Dismiss with the keyboard. The button goes away while it has focus, so focus must land on
 * something that stays on the page, unless focus was elsewhere or a newer notice stays on screen.
 * A problem that happens during the click, and more clicks from the same action, never clear the
 * newer notice. These use real timers, because the keyboard needs them. The tests about the wait
 * after a click replace `performance.now` with a clock the test sets, so they do not wait.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import { noteLostAnswers } from './lost-answers';
import { LostAnswersNotice } from './parts';
import { currentScope, mineStep, minePage, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const NOTICE = /may not be saved/i;
const raise = () => act(() => noteLostAnswers(currentScope() as never, 'account-1'));

beforeEach(() => {
  resetKit();
  rpc.assessments.delivery.listMine.query.mockResolvedValue(
    minePage({ steps: [mineStep('01936f3e-7b1a-7c3d-8e4f-0123456789ac', 'Step one')] }),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function open(extra?: ReactNode) {
  renderPage(
    <>
      {extra}
      <Assessments />
    </>,
  );
  await screen.findByText('Step one');
}

describe.each([
  ['Enter', '{Enter}'],
  ['Space', ' '],
])('Dismiss with %s', (_name, key) => {
  it('leaves focus on something that is still on the page', async () => {
    await open();
    await raise();
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss' }));
    await user.keyboard(key);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBeNull();
  });

  // The 400 ms wait ignores this click, so the focus effect never runs. This does NOT show that the
  // check for a newer notice (`shown > 0`) in that effect is needed, and an ordinary event test
  // cannot make React flush in the other order. It only shows that focus stays on Dismiss.
  it('keeps focus on Dismiss when a newer notice appears just before it runs', async () => {
    await open();
    await raise();
    const user = userEvent.setup();
    await user.tab();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    // A new problem happens just before Dismiss runs.
    dismiss.addEventListener(
      'keydown',
      () => noteLostAnswers(currentScope() as never, 'account-1'),
      {
        capture: true,
        once: true,
      },
    );
    await user.keyboard(key);
    await waitFor(() => expect(screen.getByText(NOTICE)).toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss' }));
  });
});

describe('where focus goes when nothing usable follows', () => {
  async function openWith(after: ReactNode) {
    renderPage(
      <>
        <LostAnswersNotice />
        {after}
      </>,
    );
    await raise();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  }

  it('skips a disabled control, and anything hidden or inert, to reach a usable one', async () => {
    await openWith(
      <>
        <button disabled>off</button>
        <select disabled>
          <option>one</option>
        </select>
        <textarea disabled />
        <div hidden>
          <button>hidden one</button>
        </div>
        <div inert>
          <button>inert one</button>
        </div>
        <button>usable</button>
      </>,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'usable' }));
  });

  it('goes to the status element when there is no usable control', async () => {
    await openWith(
      <>
        <button disabled>off</button>
        <div hidden>
          <button>hidden one</button>
        </div>
        <div inert>
          <button>inert one</button>
        </div>
      </>,
    );
    expect(document.activeElement).toBe(screen.getByTestId('lost-announcement'));
  });

  // jsdom will focus some things a browser would not (for example inside an element hidden with
  // CSS rather than the `hidden` attribute). Controls hidden only by a stylesheet still need a
  // browser check.
});

describe('repeated actions', () => {
  // Only a browser shows what holding a real key does: these send the key events a held key sends,
  // with `repeat` set, and check that they are cancelled.
  it('cancels a repeated Enter or Space keydown, and not the first one or a repeated Tab', async () => {
    await open();
    await raise();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    expect(fireEvent.keyDown(dismiss, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(dismiss, { key: ' ', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(dismiss, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(dismiss, { key: ' ' })).toBe(true);
    expect(fireEvent.keyDown(dismiss, { key: 'Tab', repeat: true })).toBe(true);
  });

  it('dismisses the first notice at once with a click', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    await open();
    await raise();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('keeps a second notice for a second click inside the delay, and a click after it clears it', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    await open();
    await raise();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    // A problem happens before the second click of a double click.
    await raise();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    now += 500;
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('keeps a replacing notice for a click inside the delay, and a click after it clears it', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    await open();
    await raise();
    await raise();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    now += 500;
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('Dismiss with the mouse', () => {
  it('does not move focus that was somewhere else', async () => {
    await open(<button>outside</button>);
    await raise();
    screen.getByRole('button', { name: 'outside' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });

  it('keeps a notice that is raised during the click, even after more clicks from the same action', async () => {
    let raised = false;
    await open();
    await raise();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    // A new problem happens as the first thing the click does, before Dismiss runs.
    dismiss.addEventListener(
      'click',
      () => {
        if (raised) return;
        raised = true;
        noteLostAnswers(currentScope() as never, 'account-1');
      },
      { capture: true },
    );
    fireEvent.click(dismiss);
    fireEvent.click(dismiss);
    fireEvent.click(dismiss);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });
});
