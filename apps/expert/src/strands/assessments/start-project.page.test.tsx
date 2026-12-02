// @vitest-environment jsdom
/*
 * The project Start page. A valid project link says that project tests are not available yet, with
 * a way back to My assessments, and makes no assessment request at all. Invalid links keep their
 * own text. The general notice shows on every one of these pages. The same link in the real shell,
 * with its real query settings, is tested in `shell.test.tsx`.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StartProject from './start-project.page';
import { noteLostAnswers } from './lost-answers';
import { currentScope, resetKit, rpc } from './test-kit';

const url = vi.hoisted(() => ({ search: '' }));
vi.mock('@tanstack/react-router', () => ({ useLocation: () => url.search }));
vi.mock('../../router', async () => (await import('./test-kit')).routerMock());

// The old page mounted this component, which sends the Start request. A stand-in shows whether it
// is mounted without needing a query client.
vi.mock('./start-step.practice', () => ({
  validPracticeId: (value: string) => /^[0-9a-f-]{36}$/i.test(value),
  PracticeStart: () => <p>PRACTICE START MOUNTED</p>,
}));

const projectId = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
const assessmentId = '01936f3e-7b1a-7c3d-8e4f-0123456789ac';
const consentId = '01936f3e-7b1a-7c3d-8e4f-0123456789ad';
const NOTICE = /Some answers you typed in this tab may not be saved/i;
const UNAVAILABLE = "Project tests aren't available yet.";

beforeEach(() => {
  resetKit();
  url.search = `?consentKind=invitation&consentId=${consentId}`;
});
afterEach(cleanup);

const requests = () =>
  [
    ...Object.values(rpc.assessments.delivery).flatMap((group) => Object.values(group)),
    rpc.assessments.extraTime.request.mutate,
  ].reduce((count, call) => count + call.mock.calls.length, 0);

it('says project tests are not available yet, and links back to My assessments', () => {
  render(<StartProject params={{ projectId, assessmentId }} />);
  expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to My assessments' })).toHaveAttribute(
    'href',
    '/assessments',
  );
});

it('shows no Start button, no test details, no error and no retry for a valid link', () => {
  render(<StartProject params={{ projectId, assessmentId }} />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByText(/start/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/quiz|questions|pass mark|time limit/i)).not.toBeInTheDocument();
});

it('makes no assessment request for a valid link', () => {
  render(<StartProject params={{ projectId, assessmentId }} />);
  expect(screen.queryByText('PRACTICE START MOUNTED')).not.toBeInTheDocument();
  expect(requests()).toBe(0);
});

it('accepts the same IDs as before, in any case', () => {
  render(
    <StartProject
      params={{ projectId: projectId.toUpperCase(), assessmentId: assessmentId.toUpperCase() }}
    />,
  );
  expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
});

it('keeps its own text for a link whose consent is missing or ambiguous', () => {
  url.search = `?consentKind=offer&consentId=${consentId}&consentId=${projectId}`;
  render(<StartProject params={{ projectId, assessmentId }} />);
  expect(screen.getByText(/link is incomplete/)).toBeInTheDocument();
  expect(screen.queryByText(UNAVAILABLE)).not.toBeInTheDocument();
  expect(requests()).toBe(0);
});

it('keeps its own text for a link whose IDs are not valid', () => {
  render(<StartProject params={{ projectId: 'nope', assessmentId }} />);
  expect(screen.getByText(/This project assessment is unavailable/)).toBeInTheDocument();
  expect(screen.queryByText(UNAVAILABLE)).not.toBeInTheDocument();
  expect(requests()).toBe(0);
});

it.each([
  ['a valid link', { projectId, assessmentId }, ''],
  ['an incomplete link', { projectId, assessmentId }, '?consentKind=offer'],
  ['a link with a bad ID', { projectId: 'nope', assessmentId }, undefined],
])('shows the general notice on %s', (_name, params, search) => {
  if (search !== undefined) url.search = search || url.search;
  noteLostAnswers(currentScope() as never, 'account-1');
  render(<StartProject params={params} />);
  expect(screen.getByText(NOTICE)).toBeInTheDocument();
});
