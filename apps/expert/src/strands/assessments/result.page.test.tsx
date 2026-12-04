// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ResultPage from './result.page';
import { ATTEMPT, choices, renderPage, resetKit, resultView, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const getResult = rpc.assessments.delivery.getResult.mutate;
const counted = { savedAt: '2026-12-01T10:44:00.000Z', answers: { q1: choices('b') } };

const open = async () => {
  renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const cases: Array<[string, Record<string, unknown>, Record<string, unknown>, RegExp[]]> = [
  [
    'passed',
    { passed: true, next: 'system' },
    { state: 'passed', ...counted },
    [/^Passed$/, /^Pass$/, /You passed this assessment/, /updates on its own/],
  ],
  [
    'not passed',
    {
      passed: false,
      next: 'expert',
      startPath: '/assessments/start/step/01936f3e-7b1a-7c3d-8e4f-0123456789ae',
    },
    { state: 'not_passed', ...counted },
    [/^Not passed$/, /^Fail$/, /did not pass this time/, /^What happens next$/],
  ],
  [
    'waiting',
    { next: 'ops' },
    { state: 'waiting', ...counted },
    [/Waiting for your result/, /The Aptura team will look at this next/],
  ],
  [
    'no result',
    { next: 'nobody' },
    { state: 'no_result', endReason: 'time_limit', savedAt: null, answers: {}, revision: 0 },
    [/^No result$/, /Time ran out/, /No saved answers to show/],
  ],
  [
    'cancelled',
    { next: 'ops' },
    { state: 'cancelled', endReason: 'ops_ended', ...counted },
    [/^Cancelled$/, /does not count/, /The Aptura team ended this attempt/],
  ],
  [
    'access ended',
    { next: 'ops' },
    { state: 'access_ended', endReason: 'access_ended', ...counted },
    [/Your access ended/, /saved answers are shown below/],
  ],
];

it.each(cases)(
  'shows the %s state, who acts next, and what counted',
  async (_n, view, attempt, texts) => {
    getResult.mockResolvedValue(resultView(view, attempt));
    await open();
    for (const text of texts) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  },
);

it('shows only the answers that counted, never a score or which answers were right', async () => {
  getResult.mockResolvedValue(
    resultView({ passed: false, next: 'expert' }, { state: 'not_passed', ...counted }),
  );
  await open();
  expect(screen.getByText(/Answers that counted: revision 3, saved at/)).toBeInTheDocument();
  expect(screen.getByText('Blue')).toBeInTheDocument();
  expect(screen.queryByText('Red')).not.toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/score|correct|incorrect|points|%/i);
});

it.each(['no_result', 'cancelled', 'access_ended'])(
  'never says saved answers counted when the attempt is %s',
  async (state) => {
    getResult.mockResolvedValue(
      resultView({ next: 'ops' }, { state, endReason: 'time_limit', ...counted }),
    );
    await open();
    expect(screen.getByText(/^Saved answers: revision 3, saved at/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/answers (that )?counted/i);
  },
);

it('keeps checking while the answers are marked automatically, then shows the result', async () => {
  getResult
    .mockResolvedValueOnce(resultView({ next: 'system' }, { state: 'waiting', ...counted }))
    .mockResolvedValue(
      resultView({ passed: true, next: 'nobody' }, { state: 'passed', ...counted }),
    );
  await open();
  expect(screen.getByText('Your answers are being marked.')).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getByText('You passed this assessment.')).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(getResult).toHaveBeenCalledTimes(2);
});

it('offers Check again when automatic marking takes too long', async () => {
  getResult.mockResolvedValue(resultView({ next: 'system' }, { state: 'waiting', ...counted }));
  await open();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByText(/Marking is taking longer than usual/)).toBeInTheDocument();
  getResult.mockResolvedValue(
    resultView({ passed: true, next: 'nobody' }, { state: 'passed', ...counted }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('You passed this assessment.')).toBeInTheDocument();
});

it('shows a temporary error from Check again, and removes it after a check that works', async () => {
  getResult.mockResolvedValue(resultView({ next: 'system' }, { state: 'waiting', ...counted }));
  await open();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  getResult.mockRejectedValue(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole('alert')).toBeInTheDocument();
  getResult.mockResolvedValue(resultView({ next: 'system' }, { state: 'waiting', ...counted }));
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('does not keep checking while a person decides', async () => {
  getResult.mockResolvedValue(resultView({ next: 'ops' }, { state: 'waiting', ...counted }));
  await open();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(getResult).toHaveBeenCalledTimes(1);
});

// Review comment: results pending manual review when ops turns off live scoring.
it('says the result waits for a review when the quiz holds results', async () => {
  getResult.mockResolvedValue(
    resultView({ next: 'ops', heldForReview: true }, { state: 'waiting', ...counted }),
  );
  await open();
  expect(screen.getByTestId('held-for-review')).toHaveTextContent(
    /checks every fail on this quiz before it’s shared/,
  );
  expect(screen.getByText(/The Aptura team will look at this next/)).toBeInTheDocument();
});

// Compliance C6: the expert sees their score against the pass mark, and how to ask a person.
it('shows the score against the pass mark, and how to ask a person to review a fail', async () => {
  getResult.mockResolvedValue(
    resultView(
      { passed: false, next: 'nobody', heldForReview: true, marks: { percent: 60, passMark: 70 } },
      { state: 'not_passed', ...counted },
    ),
  );
  await open();
  expect(screen.getByTestId('marks')).toHaveTextContent('You scored 60%. The pass mark is 70%.');
  expect(screen.getByText(/checked this result before it was shared/)).toBeInTheDocument();
  const ask = screen.getByTestId('ask-for-review');
  expect(ask).toHaveTextContent(/human-review requests are not connected in this demo/i);
  expect(ask.querySelector('a')).not.toBeInTheDocument();
  expect(ask).toHaveTextContent('demo placeholder; not monitored');
});

it('shows the score on a pass, with no review prompt', async () => {
  getResult.mockResolvedValue(
    resultView(
      { passed: true, next: 'nobody', marks: { percent: 90, passMark: 70 } },
      { state: 'passed', ...counted },
    ),
  );
  await open();
  expect(screen.getByTestId('marks')).toHaveTextContent('You scored 90%. The pass mark is 70%.');
  expect(screen.queryByTestId('ask-for-review')).not.toBeInTheDocument();
});

it('says nothing about a review for a normal quiz', async () => {
  getResult.mockResolvedValue(resultView({ next: 'system' }, { state: 'waiting', ...counted }));
  await open();
  expect(screen.queryByTestId('held-for-review')).not.toBeInTheDocument();
});

it('links to try again, and says when', async () => {
  getResult.mockResolvedValue(
    resultView(
      {
        passed: false,
        next: 'expert',
        startPath: '/assessments/start/step/01936f3e-7b1a-7c3d-8e4f-0123456789ae',
        retryAt: '2026-12-03T10:00:00.000Z',
      },
      { state: 'not_passed', ...counted },
    ),
  );
  await open();
  expect(screen.getByRole('link', { name: 'Try again' })).toHaveAttribute(
    'href',
    '/assessments/start/step/01936f3e-7b1a-7c3d-8e4f-0123456789ae',
  );
  expect(screen.getByText(/You can try again after/)).toBeInTheDocument();
});

// Review comment: results page copy + visual separation; "what is 'Next step: you.'" (/assessments/:id/result).
it('puts the retry under its own "What happens next" section, in plain words', async () => {
  getResult.mockResolvedValue(
    resultView(
      {
        passed: false,
        next: 'expert',
        startPath: '/assessments/start/step/01936f3e-7b1a-7c3d-8e4f-0123456789ae',
      },
      { state: 'not_passed', ...counted },
    ),
  );
  await open();
  const next = screen.getByTestId('result-next');
  expect(next).toHaveTextContent('What happens next');
  expect(next).toHaveTextContent('You can take this assessment again.');
  expect(next).toContainElement(screen.getByRole('link', { name: 'Try again' }));
  expect(document.body.textContent).not.toMatch(/Next step:/);
});

it('does not follow a start path that leaves the app', async () => {
  getResult.mockResolvedValue(
    resultView({ startPath: 'https://evil.example/', next: 'expert' }, { state: 'not_passed' }),
  );
  await open();
  expect(screen.queryByRole('link', { name: 'Try again' })).not.toBeInTheDocument();
});

it('links to the application list when there is no page for one application', async () => {
  getResult.mockResolvedValue(
    resultView(
      { application: { id: 'app-1', state: 'current' }, passed: true, next: 'nobody' },
      { state: 'passed', ...counted },
    ),
  );
  await open();
  expect(screen.getByText('Your application is up to date.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View application' })).toHaveAttribute(
    'href',
    '/applications',
  );
});

it('checks every 2 seconds while the application updates, then shows the new state', async () => {
  getResult
    .mockResolvedValueOnce(
      resultView({ application: { id: 'a', state: 'updating' } }, { state: 'passed', ...counted }),
    )
    .mockResolvedValueOnce(
      resultView({ application: { id: 'a', state: 'updating' } }, { state: 'passed', ...counted }),
    )
    .mockResolvedValue(
      resultView({ application: { id: 'a', state: 'current' } }, { state: 'passed', ...counted }),
    );
  await open();
  expect(
    screen.getByText('Your result is saved. Your application is updating.'),
  ).toBeInTheDocument();
  expect(getResult).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(getResult).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(getResult).toHaveBeenCalledTimes(3);
  expect(screen.getByText('Your application is up to date.')).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(getResult).toHaveBeenCalledTimes(3);
});

it('stops after 60 seconds with a longer-wait message and a Check again button', async () => {
  const updating = resultView(
    { application: { id: 'a', state: 'updating' } },
    { state: 'passed', ...counted },
  );
  getResult.mockResolvedValue(updating);
  await open();
  await act(() => vi.advanceTimersByTimeAsync(59_000));
  expect(screen.queryByText(/taking longer/)).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(
    screen.getByText('Your result is saved. Your application is taking longer to update.'),
  ).toBeInTheDocument();
  const calls = getResult.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(getResult).toHaveBeenCalledTimes(calls);

  getResult.mockResolvedValue(
    resultView({ application: { id: 'a', state: 'current' } }, { state: 'passed', ...counted }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('Your application is up to date.')).toBeInTheDocument();
  expect(screen.queryByText(/taking longer/)).not.toBeInTheDocument();
});

it('offers to carry on when the attempt is still open', async () => {
  getResult.mockResolvedValue(resultView({ next: 'expert' }, { state: 'open', endReason: null }));
  await open();
  expect(screen.getByRole('link', { name: 'Continue answering' })).toHaveAttribute(
    'href',
    `/assessments/${ATTEMPT}`,
  );
});

it('shows approved feedback when there is some', async () => {
  getResult.mockResolvedValue(
    resultView({ feedback: 'Good work on the protocol.', next: 'nobody' }, { state: 'passed' }),
  );
  await open();
  expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
});

it('shows a load problem with a retry', async () => {
  getResult.mockRejectedValueOnce(new Error('offline'));
  getResult.mockResolvedValue(resultView());
  await open();
  expect(screen.getByRole('alert')).toHaveTextContent(/could not be loaded/i);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('Waiting for your result')).toBeInTheDocument();
});
