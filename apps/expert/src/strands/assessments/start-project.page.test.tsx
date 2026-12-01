// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import StartProject from './start-project.page';

const url = vi.hoisted(() => ({ search: '' }));
const practice = vi.hoisted(() => vi.fn((_props: unknown) => <p>Project practice unavailable</p>));
vi.mock('@tanstack/react-router', () => ({ useLocation: () => url.search }));
vi.mock('./start-step.practice', () => ({
  PracticeStart: practice,
  validPracticeId: (value: unknown) => typeof value === 'string',
}));

const projectId = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
const assessmentId = '01936f3e-7b1a-7c3d-8e4f-0123456789ac';
const consentId = '01936f3e-7b1a-7c3d-8e4f-0123456789ad';

afterEach(cleanup);

it('preserves the exact consent source for the private availability check', () => {
  url.search = `?consentKind=invitation&consentId=${consentId}`;
  render(<StartProject params={{ projectId, assessmentId }} />);
  expect(screen.getByText('Project practice unavailable')).toBeInTheDocument();
  expect(practice.mock.calls.at(-1)?.[0]).toEqual({
    target: {
      kind: 'project_requirement',
      projectId,
      assessmentId,
      consent: { kind: 'invitation', id: consentId },
    },
  });
});

it('refuses an ambiguous consent link before it can make a request', () => {
  practice.mockClear();
  url.search = `?consentKind=offer&consentId=${consentId}&consentId=${projectId}`;
  render(<StartProject params={{ projectId, assessmentId }} />);
  expect(screen.getByText(/link is incomplete/)).toBeInTheDocument();
  expect(practice).not.toHaveBeenCalled();
});
