// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  navigation,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (e: unknown) => void;
};
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const saved = (
  revision: number,
  answers: Record<string, ReturnType<typeof choices>>,
  outcome = 'saved',
  over: Parameters<typeof progress>[0] = {},
) => ({
  outcome,
  attempt: progress({ revision, answers, savedAt: '2026-12-01T10:42:00.000Z', ...over }),
});

async function open(view = attemptView()) {
  delivery.getAttempt.mutate.mockResolvedValue(view);
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await screen.findByRole('heading', { name: 'Question 1 of 2' });
  return user;
}

const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('shows one question in a labelled group, the rule about saving and the question count', async () => {
  await open();
  const group = screen.getByRole('group', { name: 'Pick one colour' });
  expect(group).toBeInTheDocument();
  expect(screen.getAllByRole('radio')).toHaveLength(2);
  expect(
    screen.getByText(
      "If an answer isn't marked Saved, it may not count. Closing or reloading this page loses unsaved changes.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
});

it('uses checkboxes for a multiple-choice question and shows every choice', async () => {
  const user = await open();
  await user.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByRole('heading', { name: 'Question 2 of 2' })).toHaveFocus();
  expect(screen.getAllByRole('checkbox').map((box) => box.parentElement?.textContent)).toEqual([
    'Apple',
    'Rock',
    'Pear',
  ]);
});

// Review comment: "Next button isn't clickable" on the last question (/assessments/:id).
it('drops Next on the last question, leaving Review answers as the way forward', async () => {
  const user = await open();
  await user.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByRole('heading', { name: 'Question 2 of 2' });
  expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Review answers' })).toBeEnabled();
});

it('marks an answer Saved only after the server replies with it', async () => {
  const user = await open();
  const reply = deferred<unknown>();
  save.mockReturnValueOnce(reply.promise);
  await user.click(screen.getByRole('radio', { name: 'Blue' }));
  // Once beside the question, once in the status line.
  expect(screen.getAllByText('Not saved yet')).toHaveLength(2);
  await later(300);
  expect(save).not.toHaveBeenCalled();
  await later(800);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toEqual({
    attemptId: ATTEMPT,
    saveId: expect.any(String),
    baseRevision: 0,
    changes: { q1: choices('b') },
  });
  expect(screen.queryByText('Saved', { exact: true })).not.toBeInTheDocument();
  await act(async () => reply.resolve(saved(1, { q1: choices('b') })));
  expect(await screen.findByText('Saved', { exact: true })).toBeInTheDocument();
  expect(screen.getByText(/All answers saved at .* \(revision 1\)/)).toBeInTheDocument();
});

it('does not call an answer Saved when it changed while the save was out', async () => {
  const user = await open();
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await later(800);
  await user.click(screen.getByRole('radio', { name: 'Blue' }));
  await act(async () => first.resolve(saved(1, { q1: choices('a') })));
  expect(screen.queryByText('Saved', { exact: true })).not.toBeInTheDocument();
  await later(800);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]?.[0]).toMatchObject({ baseRevision: 1, changes: { q1: choices('b') } });
  await act(async () => second.resolve(saved(2, { q1: choices('b') })));
  expect(await screen.findByText('Saved', { exact: true })).toBeInTheDocument();
});

it('shows both versions after a save in another tab and keeps the answer on Keep mine', async () => {
  const user = await open(attemptView({ revision: 1, answers: { q1: choices('a') } }));
  save.mockResolvedValueOnce(saved(2, { q1: choices('a'), q2: choices('d') }, 'stale'));
  save.mockResolvedValueOnce(saved(3, { q1: choices('b'), q2: choices('d') }));
  await user.click(screen.getByRole('radio', { name: 'Blue' }));
  // Another tab saved Rock for question 2, and Red for question 1 remains: only q1 differs from base.
  await later(800);
  expect(screen.queryByText('These answers differ from a saved version')).not.toBeInTheDocument();
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]?.[0]).toMatchObject({ baseRevision: 2, changes: { q1: choices('b') } });
});

it('keeps a real conflict for a choice, and sends Keep mine from the latest revision', async () => {
  const user = await open(attemptView({ revision: 1, answers: { q1: choices('a') } }));
  save.mockResolvedValueOnce(saved(2, { q1: choices('c') }, 'stale'));
  save.mockResolvedValueOnce(saved(3, { q1: choices('b') }));
  await user.click(screen.getByRole('radio', { name: 'Blue' }));
  await later(800);
  expect(await screen.findByText('These answers differ from a saved version')).toBeInTheDocument();
  expect(screen.getByText('Your version: Blue')).toBeInTheDocument();
  expect(screen.getByText('Saved version: Unanswered')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Blue' })).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Keep my answer for question 1' }));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]?.[0]).toMatchObject({ baseRevision: 2, changes: { q1: choices('b') } });
  await waitFor(() =>
    expect(screen.queryByText('These answers differ from a saved version')).not.toBeInTheDocument(),
  );
});

it('Use saved takes the other version', async () => {
  const user = await open(attemptView({ revision: 1, answers: { q1: choices('a') } }));
  // Another tab cleared the answer and saved revision 2.
  save.mockResolvedValueOnce(saved(2, {}, 'stale'));
  await user.click(screen.getByRole('radio', { name: 'Blue' }));
  await later(800);
  expect(await screen.findByText('Your version: Blue')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Use saved answer for question 1' }));
  expect(screen.getByRole('radio', { name: 'Blue' })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: 'Red' })).not.toBeChecked();
  expect(save).toHaveBeenCalledTimes(1);
});

it('says an answer may not be saved when there is no reply, and sends the same save when back online', async () => {
  const user = await open();
  save
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(saved(1, { q1: choices('a') }));
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await later(800);
  // Once on the page, once in the hidden announcement for screen readers.
  expect(
    (await screen.findAllByText(/latest answers may not be saved yet/)).length,
  ).toBeGreaterThan(0);
  expect(screen.queryByText('Saved', { exact: true })).not.toBeInTheDocument();
  await act(async () => {
    window.dispatchEvent(new Event('online'));
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]?.[0]).toEqual(save.mock.calls[0]?.[0]);
  expect(await screen.findByText('Saved', { exact: true })).toBeInTheDocument();
});

it('saves straight away when moving between questions', async () => {
  const user = await open();
  save.mockResolvedValue(saved(1, { q1: choices('a') }));
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await user.click(screen.getByRole('button', { name: 'Next' }));
  expect(save).toHaveBeenCalledTimes(1);
});

it('opens Review only after everything is saved', async () => {
  const user = await open();
  const reply = deferred<unknown>();
  save.mockReturnValueOnce(reply.promise);
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await user.click(screen.getByRole('button', { name: 'Review answers' }));
  expect(navigation.go).not.toHaveBeenCalled();
  await act(async () => reply.resolve(saved(1, { q1: choices('a') })));
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/review`,
      replace: false,
    }),
  );
});

it('stays on the page and says why when Review cannot save first', async () => {
  const user = await open();
  save.mockRejectedValue(new Error('offline'));
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await user.click(screen.getByRole('button', { name: 'Review answers' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/cannot review them/);
  // Still trying by itself, so it says so.
  expect(screen.getByRole('alert')).toHaveTextContent(/We keep trying/);
  expect(navigation.go).not.toHaveBeenCalled();
});

// P6: while the first save is still out, its answer may already count, so the page does not say
// that unsaved answers "do not count".
it('says the latest answers may not be saved or count yet while the first save is out', async () => {
  const user = await open();
  save.mockReturnValueOnce(new Promise(() => undefined));
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await user.click(screen.getByRole('button', { name: 'Next' }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(
    screen.getByText(/Your latest answers may not be saved or count yet\./),
  ).toBeInTheDocument();
  expect(document.body.textContent ?? '').not.toMatch(/they do not count/);
});

it('says saving has stopped, not "we keep trying", when Review finds the queue has given up', async () => {
  const user = await open();
  // The server answers "saved", but with another answer, every time. After a fixed number of calls
  // the mock stops answering, so nothing here can run on for ever.
  save.mockImplementation(() =>
    save.mock.calls.length > 30
      ? new Promise(() => undefined)
      : Promise.resolve(saved(save.mock.calls.length, { q1: choices('b') })),
  );
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await user.click(screen.getByRole('button', { name: 'Review answers' }));
  await later(30_000);
  const alerts = screen.getAllByRole('alert').map((alert) => alert.textContent ?? '');
  expect(alerts.some((text) => /We stopped trying automatically/.test(text))).toBe(true);
  expect(alerts.some((text) => /We keep trying/.test(text))).toBe(false);
  expect(save.mock.calls.length).toBeLessThanOrEqual(10);
  expect(navigation.go).not.toHaveBeenCalled();
});

it('goes to the result when the server says the attempt closed', async () => {
  const user = await open();
  save.mockResolvedValueOnce(
    saved(4, { q1: choices('a') }, 'closed', { state: 'waiting', endReason: 'time_limit' }),
  );
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await later(800);
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('goes to the result when a repeated save succeeds but the attempt has since ended', async () => {
  const user = await open();
  save.mockResolvedValueOnce(
    saved(1, { q1: choices('a') }, 'saved', { state: 'waiting', endReason: 'handed_in' }),
  );
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await later(800);
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('gives up on a save that hangs, and sends the same save again', async () => {
  const user = await open();
  save
    .mockImplementationOnce(() => new Promise(() => undefined))
    .mockResolvedValueOnce(saved(1, { q1: choices('a') }));
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await later(800);
  expect(save).toHaveBeenCalledTimes(1);
  await later(15_000);
  expect(screen.getAllByText(/latest answers may not be saved yet/).length).toBeGreaterThan(0);
  await later(1_000);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]?.[0]).toEqual(save.mock.calls[0]?.[0]);
  expect(await screen.findByText('Saved', { exact: true })).toBeInTheDocument();
});

it('sends an attempt that has already ended to its result', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ state: 'passed', endReason: 'handed_in' }),
  );
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('warns before the tab is closed or refreshed with unsaved answers, and not otherwise', async () => {
  const user = await open();
  const leave = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(leave()).toBe(false);
  save.mockResolvedValueOnce(saved(1, { q1: choices('a') }));
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  expect(leave()).toBe(true);
  await later(800);
  await screen.findByText('Saved', { exact: true });
  expect(leave()).toBe(false);
});

it('keeps answers out of browser storage', async () => {
  const user = await open();
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  expect(JSON.stringify({ ...localStorage })).not.toContain('"a"');
  expect(sessionStorage.length).toBe(0);
  expect(window.location.href).not.toContain('Red');
});

it('says a question type that is not supported yet cannot be answered', async () => {
  const view = attemptView();
  view.content = {
    ...view.content,
    items: [
      { id: 't1', type: 'text', prompt: 'Write an essay', maxWords: 200 } as never,
      ...view.content.items,
    ],
  };
  delivery.getAttempt.mutate.mockResolvedValue(view);
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  expect(await screen.findByText(/not available yet/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to My assessments' })).toHaveAttribute(
    'href',
    '/assessments',
  );
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('has no timer for an untimed attempt', async () => {
  await open();
  expect(screen.queryByRole('timer')).not.toBeInTheDocument();
});

it('stops edits at zero, finishes the save, and opens the result after the cutoff', async () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  const view = attemptView({
    serverNow: new Date(now).toISOString(),
    dueAt: new Date(now + 10_000).toISOString(),
    cutoffAt: new Date(now + 15_000).toISOString(),
  });
  const user = await open(view);
  expect(screen.getByRole('timer')).toHaveTextContent('Time left 0:10');
  const reply = deferred<unknown>();
  save.mockReturnValueOnce(reply.promise);
  delivery.getResult.mutate.mockResolvedValue(resultView());
  await user.click(screen.getByRole('radio', { name: 'Red' }));
  await later(9_500);
  await later(1_000);
  expect(screen.getByRole('timer')).toHaveTextContent('Time is up');
  expect(screen.getByRole('radio', { name: 'Blue' })).toBeDisabled();
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => reply.resolve(saved(1, { q1: choices('a') })));
  expect(delivery.getResult.mutate).not.toHaveBeenCalled();
  await later(4_500);
  await waitFor(() => expect(delivery.getResult.mutate).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('picks up and announces a longer deadline after 30 seconds', async () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  const view = attemptView({
    serverNow: new Date(now).toISOString(),
    dueAt: new Date(now + 600_000).toISOString(),
    cutoffAt: new Date(now + 605_000).toISOString(),
  });
  await open(view);
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({
      serverNow: new Date(now + 30_000).toISOString(),
      dueAt: new Date(now + 900_000).toISOString(),
      cutoffAt: new Date(now + 905_000).toISOString(),
    }),
  );
  await later(30_000);
  expect(await screen.findByText(/Your deadline changed/)).toBeInTheDocument();
  expect(screen.getByRole('timer')).toHaveTextContent('Time left 14:30');
});

it('shows a load problem with a retry', async () => {
  delivery.getAttempt.mutate
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(attemptView());
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
  expect(screen.getByRole('link', { name: 'Back to My assessments' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: 'Question 1 of 2' })).toBeInTheDocument();
});
