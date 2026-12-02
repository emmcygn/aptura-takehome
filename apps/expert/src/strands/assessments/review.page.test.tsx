// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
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
const answered = { q1: choices('b'), q2: choices('c', 'e') };
const saved = { revision: 7, savedAt: '2026-12-01T10:42:00.000Z', answers: answered };

const open = () => renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);

beforeEach(() => {
  resetKit();
  delivery.getAttempt.mutate.mockResolvedValue(attemptView(saved));
});
afterEach(cleanup);

it('lists the answers that will count, with the revision, and a button for that revision', async () => {
  open();
  expect(await screen.findByText(/These are the answers that will count\./)).toHaveTextContent(
    /Saved at .* \(revision 7\)/,
  );
  expect(screen.getByText('Blue')).toBeInTheDocument();
  expect(screen.getByText('Apple')).toBeInTheDocument();
  expect(screen.getByText('Pear')).toBeInTheDocument();
  expect(screen.queryByText('Rock')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Submit revision 7' })).toBeEnabled();
  expect(screen.getByRole('link', { name: 'Back to answers' })).toHaveAttribute(
    'href',
    `/assessments/${ATTEMPT}`,
  );
  // It read a fresh copy itself, so it works when opened directly or reloaded.
  expect(delivery.getAttempt.mutate).toHaveBeenCalledTimes(1);
});

it('names what is unanswered, in words', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ ...saved, answers: { q1: choices('a') } }),
  );
  open();
  expect(await screen.findByText('Unanswered')).toBeInTheDocument();
  expect(screen.getByText(/1 question is unanswered/)).toBeInTheDocument();
});

it('submits exactly the revision on the page and opens the result', async () => {
  const user = userEvent.setup();
  delivery.submit.mutate.mockResolvedValue({
    outcome: 'submitted',
    attempt: progress({ ...saved, state: 'waiting', endReason: 'handed_in' }),
  });
  open();
  await user.click(await screen.findByRole('button', { name: 'Submit revision 7' }));
  await user.click(await screen.findByRole('button', { name: 'Hand in' }));
  expect(delivery.submit.mutate).toHaveBeenCalledWith(
    { attemptId: ATTEMPT, revision: 7 },
    expect.anything(),
  );
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('loads the new answers and asks for another look after a stale submit', async () => {
  const user = userEvent.setup();
  delivery.submit.mutate.mockResolvedValue({
    outcome: 'stale',
    attempt: progress({ ...saved, revision: 8, answers: { q1: choices('a'), q2: choices('d') } }),
  });
  open();
  await user.click(await screen.findByRole('button', { name: 'Submit revision 7' }));
  await user.click(await screen.findByRole('button', { name: 'Hand in' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Check the answers below again/);
  expect(screen.getByText('Red')).toBeInTheDocument();
  expect(screen.getByText('Rock')).toBeInTheDocument();
  // `toBeEnabled` ignores `aria-disabled`, which is what turns Submit off.
  const submit = screen.getByRole('button', { name: 'Submit revision 8' });
  expect(submit).toHaveAttribute('aria-disabled', 'true');
  await user.click(screen.getByRole('checkbox', { name: /They are revision 8/ }));
  expect(submit).not.toHaveAttribute('aria-disabled');
  expect(navigation.go).not.toHaveBeenCalled();
});

it('sends the same revision again after a lost submit reply', async () => {
  const user = userEvent.setup();
  delivery.submit.mutate.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({
    outcome: 'submitted',
    attempt: progress({ ...saved, state: 'waiting', endReason: 'handed_in' }),
  });
  open();
  await user.click(await screen.findByRole('button', { name: 'Submit revision 7' }));
  await user.click(await screen.findByRole('button', { name: 'Hand in' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/safe to repeat/);
  await user.click(screen.getByRole('button', { name: 'Submit revision 7' }));
  await user.click(screen.getByRole('button', { name: 'Hand in' }));
  await waitFor(() => expect(navigation.go).toHaveBeenCalled());
  expect(delivery.submit.mutate.mock.calls.map(([input]) => input)).toEqual([
    { attemptId: ATTEMPT, revision: 7 },
    { attemptId: ATTEMPT, revision: 7 },
  ]);
});

it('says plainly when the server refused the hand-in', async () => {
  const user = userEvent.setup();
  delivery.submit.mutate.mockRejectedValue(
    new HttpFailure(new Response(null, { status: 403 }), undefined),
  );
  open();
  await user.click(await screen.findByRole('button', { name: 'Submit revision 7' }));
  await user.click(await screen.findByRole('button', { name: 'Hand in' }));
  const alert = await screen.findByRole('alert');
  // Only this request is known to have been refused, so that is all it says.
  expect(alert).toHaveTextContent(/hand-in request was refused/);
  expect(alert).not.toHaveTextContent(/safe to repeat/);
  expect(navigation.go).not.toHaveBeenCalled();
});

it('picks up extra time, and opens the result if the attempt ended elsewhere', async () => {
  const start = Date.parse('2026-12-01T10:00:00.000Z');
  const at = (seconds: number) => new Date(start + seconds * 1_000).toISOString();
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ ...saved, serverNow: at(0), dueAt: at(600), cutoffAt: at(605) }),
  );
  open();
  expect(await screen.findByRole('timer')).toHaveTextContent(/Time left (10:00|9:5\d)/);
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ ...saved, serverNow: at(1), dueAt: at(900), cutoffAt: at(905) }),
  );
  window.dispatchEvent(new Event('focus'));
  expect(await screen.findByText(/Your deadline changed/)).toBeInTheDocument();
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ ...saved, state: 'cancelled', endReason: 'ops_ended' }),
  );
  window.dispatchEvent(new Event('focus'));
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('allows a blank hand-in only after a clear warning and a tick', async () => {
  const user = userEvent.setup();
  delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 0, answers: {} }));
  open();
  expect(await screen.findByText(/Every question is unanswered/)).toBeInTheDocument();
  const submit = screen.getByRole('button', { name: 'Submit revision 0' });
  // Off, but still focusable: it is `aria-disabled`, and clicking it does nothing.
  expect(submit).toHaveAttribute('aria-disabled', 'true');
  await user.click(screen.getByRole('checkbox', { name: /handing in with no answers/ }));
  expect(submit).not.toHaveAttribute('aria-disabled');
});

it('goes to the result when the attempt has already closed', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ state: 'waiting', endReason: 'handed_in', ...saved }),
  );
  open();
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    }),
  );
});

it('shows a load problem with a way back', async () => {
  delivery.getAttempt.mutate.mockRejectedValue(new Error('offline'));
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
  expect(screen.getByRole('link', { name: 'Back to My assessments' })).toBeInTheDocument();
});
