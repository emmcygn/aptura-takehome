// @vitest-environment jsdom
/*
 * Submit sends one hand-in at a time, and works again after an error that can be retried. These
 * tests passed without Review's own `running` ref, so they do not show that the ref is needed: the
 * shared Button very likely blocks a second click first (from reading its code, not tested here).
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { acquireQueue } from './attempt-queues';
import ReviewPage from './review.page';
import { ATTEMPT, attemptView, choices, currentScope, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const never = () => new Promise<never>(() => undefined);
const submit = () => screen.getByRole('button', { name: 'Submit revision 7' });

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({
      revision: 7,
      savedAt: '2026-12-01T10:42:00.000Z',
      answers: { q1: choices('b') },
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Submit asks first: this answers the question once, whatever the clicks before it. */
function confirmHandIn() {
  const handIn = screen.queryByRole('button', { name: 'Hand in' });
  if (handIn) fireEvent.click(handIn);
}

async function open() {
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}

describe('Submit', () => {
  it('sends one request for two clicks in the same event loop', async () => {
    await open();
    delivery.submit.mutate.mockReturnValue(never());
    const button = submit();
    act(() => {
      button.click();
      button.click();
    });
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
    expect(document.activeElement === button || document.activeElement === document.body).toBe(
      true,
    );
  });

  it('sends one request for two clicks in one React batch, and keeps focus on Submit', async () => {
    await open();
    delivery.submit.mutate.mockReturnValue(never());
    submit().focus();
    const button = submit();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(button);
    });
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(submit());
  });

  it('sends one request when both clicks arrive before React has drawn anything', async () => {
    delivery.submit.mutate.mockReturnValue(never());
    renderPage(
      <>
        <button
          onClick={() => {
            // Two clicks inside one React event: no update can have been drawn between them.
            const target = screen.getByRole('button', { name: 'Submit revision 7' });
            target.click();
            target.click();
          }}
        >
          double
        </button>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </>,
    );
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'double' }));
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });

  it('sends one request for repeated Enter', async () => {
    await open();
    delivery.submit.mutate.mockReturnValue(never());
    submit().focus();
    const button = submit();
    // A browser sends a click for each Enter on a focused button, and repeats while it is held.
    for (let press = 0; press < 3; press += 1) {
      fireEvent.keyDown(button, { key: 'Enter' });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: 'Enter' });
    }
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });

  // Submit is off here because answers typed earlier are not saved, not because it is working. The
  // shared Button also ignores a click on an `aria-disabled` button, so this test does not show
  // that Review's own click check (`canSubmit ? submit() : undefined`) is needed. It does test the
  // rule that Submit waits for saved answers: that is `canSubmit`'s `!unsaved`.
  it('sends nothing for a click or Enter while answers are unsaved', async () => {
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      attemptView({ revision: 7, answers: { q1: choices('b') } }) as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    delivery.saveAnswers.mutate.mockReturnValue(never());
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    acquired.entry.queue.saveSoon();
    // If Submit were sent, this keeps it from returning nothing, which could crash the page.
    delivery.submit.mutate.mockReturnValue(never());
    await open();
    submit().focus();
    fireEvent.click(submit());
    fireEvent.keyDown(submit(), { key: 'Enter' });
    fireEvent.click(submit());
    fireEvent.keyUp(submit(), { key: 'Enter' });
    await later(0);
    // Checked first: no request. Turning off the rule that Submit waits for saved answers
    // (`canSubmit`'s `!unsaved`) would fail here, by sending Submit.
    expect(delivery.submit.mutate).not.toHaveBeenCalled();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
  });

  it('works again after an error that can be retried', async () => {
    await open();
    delivery.submit.mutate.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(submit());
    confirmHandIn();
    await later(0);
    delivery.submit.mutate.mockReturnValueOnce(never());
    fireEvent.click(submit());
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(2);
  });

  it('works again after a definite failure', async () => {
    await open();
    delivery.submit.mutate.mockRejectedValueOnce(
      new TRPCClientError('no', {
        cause: new HttpFailure(new Response(null, { status: 400 }), {
          error: {
            message: 'no',
            code: -32600,
            data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'invalid_input' },
          },
        }),
      }),
    );
    fireEvent.click(submit());
    confirmHandIn();
    await later(0);
    delivery.submit.mutate.mockReturnValueOnce(never());
    fireEvent.click(submit());
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(2);
  });

  it('works again after a result that was unknown', async () => {
    await open();
    delivery.submit.mutate.mockReturnValueOnce(never());
    fireEvent.click(submit());
    confirmHandIn();
    await later(15_000);
    delivery.submit.mutate.mockReturnValueOnce(never());
    fireEvent.click(submit());
    confirmHandIn();
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(2);
  });
});
