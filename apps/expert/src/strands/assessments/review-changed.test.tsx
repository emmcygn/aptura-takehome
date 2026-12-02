// @vitest-environment jsdom
/*
 * The person hands in exactly what they checked. If the saved answers or their revision change, or
 * a Submit comes back `stale`, any advice to send the same revision again goes, and so do the
 * choices made for the old answers. Nothing can be sent until the person confirms the new revision.
 * A click meant for the old answers never sends the new ones.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  navigation,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const load = delivery.getAttempt.mutate;
const send = delivery.submit.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const CHANGED = 'Your saved answers changed. Check the answers below again.';
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

const BLUE = { q1: choices('b') };
const RED = { q1: choices('a') };
type Over = Parameters<typeof progress>[0];
const base = (over: Over = {}): Over => ({
  revision: 7,
  savedAt: at(0),
  answers: BLUE,
  serverNow: at(0),
  dueAt: at(3_600),
  cutoffAt: at(3_605),
  ...over,
});
const view = (over: Over = {}) => attemptView(base(over));
const eight = { revision: 8, answers: RED, serverNow: at(1) };
const stale = (over: Over = eight) => ({ outcome: 'stale', attempt: progress(base(over)) });

function held() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const submit = (revision: number) =>
  screen.getByRole('button', { name: `Submit revision ${revision}` });
/** Submit asks first. This clicks it, then answers the question if it was asked. */
const press = (revision: number) => {
  fireEvent.click(submit(revision));
  const handIn = screen.queryByRole('button', { name: 'Hand in' });
  if (handIn) fireEvent.click(handIn);
};
const confirmBox = (revision: number) =>
  screen.getByRole('checkbox', {
    name: `I have checked the answers above. They are revision ${revision}.`,
  });
const anyConfirmBox = () => screen.queryByRole('checkbox', { name: /I have checked the answers/ });
const sent = () => send.mock.calls.map(([input]) => input as unknown);

/** Hides and shows the page, as the shell does. */
function Switch({ children }: { children: ReactNode }) {
  const [hidden, setHidden] = useState(false);
  return (
    <>
      <button onClick={() => setHidden(!hidden)}>toggle</button>
      <Activity mode={hidden ? 'hidden' : 'visible'}>{children}</Activity>
    </>
  );
}
const toggle = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
  await later(0);
};

async function open() {
  renderPage(
    <Switch>
      <ReviewPage params={{ attemptId: ATTEMPT }} />
    </Switch>,
  );
  await later(0);
}

/** Revision 8 is on the page, with nothing confirmed, and nothing can be sent. */
async function expectUnconfirmed(revision = 8) {
  expect(screen.getByText(CHANGED)).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/Submit the same revision|safe to repeat/);
  expect(confirmBox(revision)).not.toBeChecked();
  expect(submit(revision)).toHaveAttribute('aria-disabled', 'true');
  const before = send.mock.calls.length;
  press(revision);
  await later(0);
  expect(send).toHaveBeenCalledTimes(before);
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  load.mockResolvedValue(view());
  send.mockReturnValue(new Promise(() => undefined));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('after a slow stale reply', () => {
  it('the new revision must be confirmed, and then exactly that one is sent', async () => {
    await open();
    expect(anyConfirmBox()).toBeNull();
    const reply = held();
    send.mockReturnValueOnce(reply.promise);
    press(7);
    await later(5_000);
    await act(async () => reply.resolve(stale()));
    expect(screen.getByText('Red')).toBeInTheDocument();
    expect(screen.queryByText('Blue')).not.toBeInTheDocument();
    await expectUnconfirmed();
    expect(document.activeElement).toHaveTextContent(CHANGED);

    fireEvent.click(confirmBox(8));
    press(8);
    await later(0);
    expect(sent()).toEqual([
      { attemptId: ATTEMPT, revision: 7 },
      { attemptId: ATTEMPT, revision: 8 },
    ]);
  });

  it('a click, or a double tap, left over from the old answers sends nothing', async () => {
    await open();
    const reply = held();
    send.mockReturnValueOnce(reply.promise);
    const button = submit(7);
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => reply.resolve(stale()));
    for (const type of ['pointerDown', 'pointerUp', 'click', 'click', 'doubleClick'] as const) {
      fireEvent[type](button);
      await later(0);
    }
    expect(send).toHaveBeenCalledTimes(1);
    await expectUnconfirmed();
  });

  it('a click before React draws the new answers does not send the old revision again', async () => {
    await open();
    const reply = held();
    send.mockReturnValueOnce(reply.promise);
    const button = submit(7);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    // Clicks run in the microtasks around the reply, inside one `act`, so React draws only at the end.
    await act(async () => {
      reply.resolve(stale());
      for (let turn = 0; turn < 30; turn += 1) {
        await Promise.resolve();
        button.click();
      }
    });
    await later(0);
    expect(send).toHaveBeenCalledTimes(1);
    await expectUnconfirmed();
  });

  it.each(['{Enter}', ' '])('the key "%s", pressed again and again, sends nothing', async (key) => {
    vi.useRealTimers();
    const user = userEvent.setup();
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    const reply = held();
    send.mockReturnValueOnce(reply.promise);
    (await screen.findByRole('button', { name: 'Submit revision 7' })).focus();
    await user.keyboard(key);
    await user.click(await screen.findByRole('button', { name: 'Hand in' }));
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => reply.resolve(stale()));
    await screen.findByText(CHANGED);
    // Focus is on the message by now. Then the same keys on the button itself.
    await user.keyboard(key.repeat(3));
    submit(8).focus();
    await user.keyboard(key.repeat(3));
    expect(send).toHaveBeenCalledTimes(1);
    expect(confirmBox(8)).not.toBeChecked();
  });

  it('must be confirmed again after each one, even for a revision that was confirmed', async () => {
    await open();
    send.mockResolvedValueOnce(stale());
    press(7);
    await later(0);
    fireEvent.click(confirmBox(8));
    send.mockResolvedValueOnce(stale({ revision: 9, answers: BLUE, serverNow: at(2) }));
    press(8);
    await later(0);
    await expectUnconfirmed(9);
    fireEvent.click(confirmBox(9));
    // The same revision and answers as on the page. It was still refused as `stale`.
    send.mockResolvedValueOnce(stale({ revision: 9, answers: BLUE, serverNow: at(3) }));
    press(9);
    await later(0);
    await expectUnconfirmed(9);
  });

  it('that comes while the page is hidden keeps Submit off until the new answers load', async () => {
    await open();
    const reply = held();
    send.mockReturnValueOnce(reply.promise);
    press(7);
    await later(0);
    await toggle();
    await act(async () => reply.resolve(stale()));
    const again = held();
    load.mockReturnValue(again.promise);
    await toggle();
    // The old answers are still on the page, but the server has newer ones. There is nothing here
    // to check or confirm yet.
    expect(screen.getByText('Your saved answers changed.')).toBeInTheDocument();
    expect(anyConfirmBox()).toBeNull();
    press(7);
    await later(0);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => again.resolve(view(eight)));
    expect(screen.getByText('Red')).toBeInTheDocument();
    await expectUnconfirmed();
  });

  it('does not go back to older answers when a slower read arrives after it', async () => {
    await open();
    const slow = held();
    load.mockReturnValue(slow.promise);
    await toggle();
    await toggle();
    send.mockResolvedValueOnce(stale());
    press(7);
    await later(0);
    await act(async () => slow.resolve(view()));
    expect(screen.getByText('Red')).toBeInTheDocument();
    expect(screen.queryByText('Blue')).not.toBeInTheDocument();
    await expectUnconfirmed();
  });
});

describe('after a Submit whose result is not known', () => {
  async function unclear() {
    await open();
    send.mockRejectedValueOnce(new TypeError('Network unreachable'));
    press(7);
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(/Submit the same revision again/);
  }

  it('sends the same revision again when nothing changed, with nothing to confirm', async () => {
    await unclear();
    await toggle();
    await toggle();
    expect(screen.getByRole('alert')).toHaveTextContent(/Submit the same revision again/);
    expect(anyConfirmBox()).toBeNull();
    press(7);
    await later(0);
    expect(sent()).toEqual([
      { attemptId: ATTEMPT, revision: 7 },
      { attemptId: ATTEMPT, revision: 7 },
    ]);
  });

  it.each([
    ['a new revision', eight],
    ['a new revision with the same answers', { ...eight, answers: BLUE }],
    ['other answers in the same revision', { answers: RED, serverNow: at(1) }],
  ])('drops that advice when the page is shown again with %s', async (_name, change) => {
    await unclear();
    await toggle();
    load.mockResolvedValue(view(change));
    await toggle();
    await expectUnconfirmed(change === eight || 'revision' in change ? 8 : 7);
  });

  it("drops it when the 30-second read shows another tab's save", async () => {
    await unclear();
    load.mockResolvedValue(view({ ...eight, serverNow: at(30) }));
    await later(30_000);
    expect(screen.getByText('Red')).toBeInTheDocument();
    await expectUnconfirmed();
  });

  it('does not give that advice if its reply is lost after the answers changed', async () => {
    await open();
    const reply = held();
    send.mockReturnValueOnce(reply.promise);
    press(7);
    load.mockResolvedValue(view({ ...eight, serverNow: at(1) }));
    act(() => void window.dispatchEvent(new Event('focus')));
    await later(0);
    expect(screen.getByText('Red')).toBeInTheDocument();
    await act(async () => reply.reject(new TypeError('Network unreachable')));
    // What is known is still said, without the advice.
    expect(
      screen.getByText('We could not confirm whether your answers were handed in.'),
    ).toBeInTheDocument();
    await expectUnconfirmed();
  });

  it('a new Review page (Back) gives no old advice, and sends only what it shows', async () => {
    await unclear();
    cleanup();
    load.mockResolvedValue(view(eight));
    await open();
    expect(document.body.textContent).not.toMatch(/same revision/);
    press(8);
    await later(0);
    expect(sent().at(-1)).toEqual({ attemptId: ATTEMPT, revision: 8 });
  });

  it('ignores an older read', async () => {
    await unclear();
    await toggle();
    load.mockResolvedValue(view({ revision: 6, answers: RED }));
    await toggle();
    expect(screen.getByText('Blue')).toBeInTheDocument();
    expect(submit(7)).toBeInTheDocument();
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
  });
});

describe('what was confirmed', () => {
  it('is not kept when the answers change again before Submit', async () => {
    await open();
    send.mockResolvedValueOnce(stale());
    press(7);
    await later(0);
    fireEvent.click(confirmBox(8));
    expect(submit(8)).not.toHaveAttribute('aria-disabled');
    load.mockResolvedValue(view({ revision: 9, answers: BLUE, serverNow: at(30) }));
    await later(30_000);
    await expectUnconfirmed(9);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('includes the choice to hand in blank answers, which must be made again', async () => {
    load.mockResolvedValue(view({ answers: {} }));
    await open();
    const blank = () =>
      screen.getByRole('checkbox', { name: 'I understand I am handing in with no answers.' });
    fireEvent.click(blank());
    send.mockResolvedValueOnce(stale({ revision: 8, answers: {}, serverNow: at(1) }));
    press(7);
    await later(0);
    expect(blank()).not.toBeChecked();
    await expectUnconfirmed();
    fireEvent.click(confirmBox(8));
    expect(submit(8)).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(blank());
    expect(submit(8)).not.toHaveAttribute('aria-disabled');
  });

  it('cannot be given after the cutoff, and the message offers no check then', async () => {
    load.mockResolvedValue(view({ dueAt: at(10), cutoffAt: at(15) }));
    delivery.getResult.mutate.mockReturnValue(new Promise(() => undefined));
    await open();
    send.mockResolvedValueOnce(stale({ ...eight, dueAt: at(10), cutoffAt: at(15) }));
    press(7);
    await later(0);
    await later(15_100);
    expect(screen.getByText('Your saved answers changed.')).toBeInTheDocument();
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    expect(anyConfirmBox()).toBeNull();
    expect(submit(8)).toHaveAttribute('aria-disabled', 'true');
    expect(navigation.go).not.toHaveBeenCalled();
  });
});
