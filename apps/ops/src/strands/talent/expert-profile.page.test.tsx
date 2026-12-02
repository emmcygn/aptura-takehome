// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import ExpertProfileLink from './experts.slot';
import {
  DANA,
  OMAR,
  PRIVATE,
  Refused,
  deferred,
  expectNoAccess,
  openApp,
  opsProfile,
  refusals,
  reload,
} from './talent-test-support';

const path = (expertId: string) => `/profiles/experts/${expertId}`;

it('shows only what the expert added, and says where it came from', async () => {
  const { sent } = openApp(path(DANA));
  expect(await screen.findByRole('heading', { name: 'Dana Voss', level: 2 })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Expert profile', level: 1 })).toBeVisible();
  const skills = within(screen.getByRole('region', { name: 'Skills' }));
  expect(skills.getByText('valuation')).toBeVisible();
  expect(skills.getByText('Added by the expert, not checked by Aptura')).toBeVisible();
  // Each empty section says so by itself.
  expect(
    within(screen.getByRole('region', { name: 'Fields' })).getByText(
      'Skills and fields appear here once the expert confirms or adds them.',
    ),
  ).toBeVisible();
  expect(screen.getByText(/only ones they accepted are here/)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/\b(domains?|credentials?|quote|score|retry)\b/i);
  expect(sent('profiles.getForOps')).toEqual([{ expertId: DANA }]);
});

it('says both sections are empty', async () => {
  openApp(path(DANA), { 'profiles.getForOps': () => opsProfile([], []) });
  expect(
    await screen.findAllByText(
      'Skills and fields appear here once the expert confirms or adds them.',
    ),
  ).toHaveLength(2);
});

it('shows nothing about someone who’s been erased', async () => {
  openApp(path(DANA), {
    'profiles.getForOps': () => ({
      ...opsProfile(['valuation'], ['finance']),
      expert: { id: DANA, name: PRIVATE, erased: true },
    }),
  });
  expect(await screen.findByText("This expert's details have been erased")).toBeVisible();
  expect(document.body.textContent).not.toMatch(/valuation|finance|PRIVATE/);
});

it('always loads what’s shared now, and ignores a late reply about someone else', async () => {
  const late = deferred<unknown>();
  const { router, handlers, sent } = openApp(path(DANA));
  await screen.findByText('valuation');
  await act(() => router.navigate({ to: '/jobs' }));
  await screen.findByRole('heading', { name: 'Jobs', level: 1 });
  handlers['profiles.getForOps'] = ({ expertId }) =>
    expertId === DANA
      ? late.promise
      : { ...opsProfile(['excel']), expert: { id: OMAR, name: 'Omar Field', erased: false } };
  await act(() => router.navigate({ to: path(DANA) }));
  await waitFor(() => expect(sent('profiles.getForOps')).toHaveLength(2));
  expect(screen.queryByText('valuation')).toBeNull();

  await act(() => router.navigate({ to: path(OMAR) }));
  expect(await screen.findByText('Omar Field')).toBeVisible();
  await act(async () => late.resolve(opsProfile(['valuation'])));
  expect(screen.queryByText('valuation')).toBeNull();
  expect(screen.queryByText('Dana Voss')).toBeNull();
});

it.each([
  [new Refused('wrong_role', 403), "You don't have access to this"],
  [new Refused('not_found', 404), "We couldn't find this expert"],
  [new Refused('bad_request', 400), "We couldn't load this expert"],
])('shows a clear error, and nothing private (%#)', async (reply, title) => {
  openApp(path(DANA), { 'profiles.getForOps': () => reply });
  expect(await screen.findByText(title)).toBeVisible();
  expect(document.body.textContent).not.toContain(PRIVATE);
});

it.each(refusals)('clears a profile if loading it again is refused (%#)', async (reply) => {
  const app = openApp(path(DANA));
  expect(await screen.findByText('valuation')).toBeVisible();
  app.handlers['profiles.getForOps'] = () => reply;
  await reload(app, 'ops-profile');
  await expectNoAccess(app, ['Dana Voss', 'valuation', PRIVATE]);

  const late = deferred<unknown>();
  app.handlers['profiles.getForOps'] = () => late.promise;
  await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(app.sent('profiles.getForOps')).toHaveLength(3));
  expect(app.sent('matching.listProjects')).toHaveLength(1);
  expect(document.body).not.toHaveTextContent('Dana Voss');
  await act(async () => late.resolve(opsProfile(['excel'])));
  expect(await screen.findByText('excel')).toBeVisible();
  expect(screen.queryByText('valuation')).toBeNull();
});

it('asks for nothing if the ID isn’t valid, and only links to a real one', async () => {
  const { sent } = openApp('/profiles/experts/not-an-id');
  expect(await screen.findByText("We couldn't find this expert")).toBeVisible();
  expect(sent('profiles.getForOps')).toEqual([]);
  for (const expertId of [undefined, '', '<script>']) {
    const none = render(<ExpertProfileLink params={{ expertId }} />);
    expect(none.container).toBeEmptyDOMElement();
    none.unmount();
  }
});
