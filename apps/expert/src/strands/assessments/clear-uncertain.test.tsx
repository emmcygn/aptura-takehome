// @vitest-environment jsdom
/*
 * Going from blank to an answer, starting to save it, then clearing it again leaves the page with
 * nothing typed and nothing saved, but the server may hold the answer. Until the clear itself is
 * saved or refused, the page still has unsaved work: it says so, warns before the tab closes or
 * the person signs out, and the review page cannot hand in the old answer.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasUnsavedWork } from '../../unsaved-work';
import AttemptPage from './attempt.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const never = () => new Promise<never>(() => undefined);
const unloadWarns = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

/** Blank to Red, the save started, and then the answer cleared again. */
async function clearedWhileSaving(
  how: 'running' | 'offline' | 'lost',
  over: Parameters<typeof attemptView>[0] = {},
) {
  delivery.getAttempt.mutate.mockResolvedValue(attemptView(over));
  let reply: (value: unknown) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  save.mockReturnValue(
    new Promise((resolve, reject) => {
      reply = resolve;
      fail = reject;
    }),
  );
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
  if (how !== 'running') {
    await act(async () => fail(new Error('offline')));
    await later(0);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Clear my answer' }));
  await later(0);
  return { reply, fail };
}

describe.each(['running', 'offline', 'lost'] as const)('a clear while the save is %s', (how) => {
  it('still shows unsaved work, and never says everything is saved', async () => {
    await clearedWhileSaving(how);
    expect(screen.getByRole('radio', { name: 'Red' })).not.toBeChecked();
    expect(screen.queryByText(/All answers saved/)).not.toBeInTheDocument();
    expect(screen.queryByText('Saved', { exact: true })).not.toBeInTheDocument();
    expect(
      screen.getAllByText(/Not saved yet|Saving…|not saved|Try saving/i).length,
    ).toBeGreaterThan(0);
  });

  it('warns before the tab closes, and before signing out', async () => {
    await clearedWhileSaving(how);
    expect(unloadWarns()).toBe(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    expect(hasUnsavedWork(currentScope().gone)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('keeps the review page from handing in the old answer', async () => {
    await clearedWhileSaving(how);
    cleanup();
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 1, savedAt: '2026-12-01T10:42:00.000Z' }),
    );
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(/not saved|still being saved/);
    expect(screen.getByRole('button', { name: 'Submit revision 1' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('after the clear', () => {
  it('is saved once the server confirms both, with the later answer going out after', async () => {
    const { reply } = await clearedWhileSaving('running');
    save.mockResolvedValue({
      outcome: 'saved',
      attempt: progress({ revision: 3, savedAt: '2026-12-01T10:43:00.000Z', answers: {} }),
    });
    await act(async () =>
      reply({
        outcome: 'saved',
        attempt: progress({
          revision: 2,
          savedAt: '2026-12-01T10:42:00.000Z',
          answers: { q1: choices('a') },
        }),
      }),
    );
    await later(900);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toMatchObject({ baseRevision: 2, changes: { q1: null } });
    expect(screen.getByText(/All answers saved at/)).toBeInTheDocument();
    expect(unloadWarns()).toBe(false);
  });

  it('shows a conflict when another tab saved the answer first', async () => {
    const { reply } = await clearedWhileSaving('running');
    save.mockReturnValue(never());
    await act(async () =>
      reply({
        outcome: 'stale',
        attempt: progress({
          revision: 2,
          savedAt: '2026-12-01T10:42:00.000Z',
          answers: { q1: choices('a') },
        }),
      }),
    );
    await later(0);
    expect(screen.getByText('Your version: Unanswered')).toBeInTheDocument();
    expect(screen.getByText('Saved version: Red')).toBeInTheDocument();
  });

  it('does not say the clear counted when time runs out first', async () => {
    await clearedWhileSaving('running', {
      serverNow: at(0),
      dueAt: at(10),
      cutoffAt: at(15),
    });
    await later(11_000);
    expect(screen.getByRole('timer')).toHaveTextContent('Time is up');
    expect(screen.queryByText(/All answers saved/)).not.toBeInTheDocument();
    expect(unloadWarns()).toBe(true);
  });
});
