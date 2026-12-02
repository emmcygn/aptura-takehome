// @vitest-environment jsdom
/*
 * The attempt page tells the person about unsaved answers once, and truthfully. It says saving
 * carries on only while it really does. Once automatic saving has stopped, it says so, and how to
 * start it again.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { ATTEMPT, attemptView, choices, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const save = rpc.assessments.delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const at = (seconds: number) =>
  new Date(Date.parse('2026-12-01T10:00:00.000Z') + seconds * 1_000).toISOString();

const MAY_NOT_COUNT = "If an answer isn't marked Saved, it may not count.";
const KEEP_TRYING = /while we keep trying to save them/;
const STOPPED =
  'Going to another page in this tab keeps your unsaved answers, but they are not being saved now. Use Try saving again.';

/** How many times the page says this, counting only the words that are drawn. */
const times = (text: string) => (document.body.textContent ?? '').split(text).length - 1;

function badRequest() {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 400 }), {
      error: {
        message: 'no',
        code: -32600,
        data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'bad_request' },
      },
    }),
  });
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  rpc.assessments.delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ revision: 4, savedAt: at(0), answers: { q1: choices('b') }, serverNow: at(0) }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function typeRed() {
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
}

describe('the unsaved-answer text on the attempt page', () => {
  it('says "it may not count" once while an answer waits to be sent', async () => {
    await typeRed();
    expect(screen.getByText(KEEP_TRYING)).toBeInTheDocument();
    expect(times(MAY_NOT_COUNT)).toBe(1);
  });

  it('says saving carries on while a save is out, and that it may not count yet', async () => {
    save.mockReturnValue(new Promise(() => undefined));
    await typeRed();
    await later(800);
    expect(screen.getByText(KEEP_TRYING)).toHaveTextContent(
      'Your latest answers may not be saved or count yet.',
    );
    expect(times(MAY_NOT_COUNT)).toBe(1);
  });

  it('says saving has stopped after a final error, and never that it keeps trying', async () => {
    save.mockRejectedValue(badRequest());
    await typeRed();
    await later(800);
    expect(screen.getByRole('button', { name: 'Try saving again' })).toBeInTheDocument();
    expect(screen.queryByText(KEEP_TRYING)).toBeNull();
    expect(screen.getByText(STOPPED)).toBeInTheDocument();
  });

  it('says saving has stopped once the automatic tries run out', async () => {
    save.mockRejectedValue(new TypeError('Network unreachable'));
    await typeRed();
    await later(800);
    expect(screen.getByText(KEEP_TRYING)).toBeInTheDocument();
    await later(600_000);
    // In the status line and its announcement.
    expect(screen.getAllByText(/We stopped trying automatically/).length).toBeGreaterThan(0);
    expect(screen.queryByText(KEEP_TRYING)).toBeNull();
    expect(screen.getByText(STOPPED)).toBeInTheDocument();
  });
});
