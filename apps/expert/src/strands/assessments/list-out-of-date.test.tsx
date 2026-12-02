// @vitest-environment jsdom
/*
 * When a hand-in is accepted, My assessments reads its list again once. Until a list asked for
 * after that hand-in arrives, the steps it shows can be from before it. The list does not show an
 * old step's status as if it were current. It says it may be out of date, and offers Retry.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import { beginHandIn } from './hand-in';
import {
  ATTEMPT,
  STEP,
  currentScope,
  mineAttempt,
  mineStep,
  minePage,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const listMine = rpc.assessments.delivery.listMine.query;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const OUT_OF_DATE = 'A hand-in was just accepted, so this list may be out of date.';
const NOT_KNOWN = 'Status not known yet. Retry to check.';
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cd';

/** One step in progress, with its open attempt. The API does not say which attempt is the step's. */
const before = () =>
  minePage({
    steps: [{ ...mineStep(STEP, 'Protocol quiz step'), stepState: 'in_progress' }],
    attempts: [{ ...mineAttempt(ATTEMPT, 'Protocol quiz'), state: 'open', endedAt: null }],
  });
const after = () =>
  minePage({
    steps: [{ ...mineStep(STEP, 'Protocol quiz step'), stepState: 'passed' }],
    attempts: [{ ...mineAttempt(ATTEMPT, 'Protocol quiz'), state: 'passed' }],
  });

function held() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const accept = (attemptId = ATTEMPT) =>
  act(() => beginHandIn(currentScope() as never, 'account-1', attemptId).accepted());
const stepText = () => screen.getByText('Protocol quiz step').parentElement!;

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

/** The step's old status, shown as if it were current. */
function expectNoOldStatus() {
  expect(stepText()).not.toHaveTextContent(/In progress/);
  expect(screen.queryByRole('link', { name: 'Continue Protocol quiz step' })).toBeNull();
  expect(stepText()).toHaveTextContent(NOT_KNOWN);
  expect(screen.getByRole('alert')).toHaveTextContent(OUT_OF_DATE);
}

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

async function open() {
  listMine.mockResolvedValueOnce(before());
  renderPage(<Assessments />);
  await later(0);
  expect(stepText()).toHaveTextContent(/In progress/);
  expect(screen.getByRole('link', { name: 'Continue Protocol quiz step' })).toBeInTheDocument();
}

describe('after a hand-in is accepted', () => {
  it('says the list may be out of date while it reads again, and is current after', async () => {
    await open();
    const again = held();
    listMine.mockReturnValueOnce(again.promise);
    await accept();
    expectNoOldStatus();
    await act(async () => again.resolve(after()));
    expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
    expect(screen.queryByText(NOT_KNOWN)).toBeNull();
    expect(stepText()).toHaveTextContent(/Passed/);
  });

  it.each([
    ['fails', () => Promise.reject(new TypeError('Network unreachable'))],
    ['never answers within the time limit', () => new Promise(() => undefined)],
  ])('keeps saying so when the read %s, and Retry reads again', async (_name, reply) => {
    await open();
    listMine.mockImplementationOnce(reply);
    await accept();
    await later(20_000);
    expectNoOldStatus();
    // The step can still be opened. Start shows its real state.
    expect(screen.getByRole('link', { name: 'Open Protocol quiz step' })).toHaveAttribute(
      'href',
      `/assessments/start/step/${STEP}`,
    );
    listMine.mockResolvedValueOnce(after());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await later(0);
    expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
    expect(stepText()).toHaveTextContent(/Passed/);
  });

  it('keeps saying so if Retry fails too', async () => {
    await open();
    listMine.mockRejectedValue(new TypeError('Network unreachable'));
    await accept();
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await later(0);
    expectNoOldStatus();
  });

  it('says so for the old list it still shows after being hidden while the hand-in was accepted', async () => {
    listMine.mockResolvedValueOnce(before());
    renderPage(
      <Switch>
        <Assessments />
      </Switch>,
    );
    await later(0);
    await toggle();
    await accept();
    // Shown again, it reads its list again. Until that comes, the old list is all it has.
    const again = held();
    listMine.mockReturnValueOnce(again.promise);
    await toggle();
    expectNoOldStatus();
    await act(async () => again.resolve(after()));
    expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
    expect(stepText()).toHaveTextContent(/Passed/);
  });

  it('is not said for a list asked for after the hand-in', async () => {
    await accept(OTHER);
    await open();
    expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
  });

  it('is not said for a hand-in on another sign-in', async () => {
    await open();
    act(() =>
      beginHandIn({ gone: new AbortController().signal } as never, 'account-1', ATTEMPT).accepted(),
    );
    await later(0);
    expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
    expect(stepText()).toHaveTextContent(/In progress/);
  });
});
