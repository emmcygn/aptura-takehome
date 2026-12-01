// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Page from './profile.page';
import type { MyTerms } from './term-picker';

const requests = vi.hoisted(() => ({
  getMine: vi.fn(),
  listTerms: vi.fn(),
  addTerm: vi.fn(),
  removeTerm: vi.fn(),
}));

vi.mock('../../slots', () => ({ PageSlot: () => null }));
vi.mock('../../router', () => {
  const rpc = {
    profiles: {
      getMine: { query: requests.getMine },
      listTerms: { query: requests.listTerms },
      addTerm: { mutate: requests.addTerm },
      removeTerm: { mutate: requests.removeTerm },
    },
  };
  const scope = {
    rpc,
    query: (key: readonly unknown[], read: (client: typeof rpc, signal: AbortSignal) => unknown) =>
      queryOptions({ queryKey: key, queryFn: ({ signal }) => read(rpc, signal) }),
  };
  return { usePrivateApi: () => scope };
});

type Term = MyTerms['profile']['values']['skills'][number];
const term = (value: string, origin: Term['source']['origin'] = 'expert'): Term => ({
  value,
  source: {
    origin,
    parseId: null,
    checkedAt: null,
    confidence: null,
    strength: 'claimed',
    evidence: [],
  },
});

function mine(over: Partial<Record<'skills' | 'domains' | 'removed', Term[]>> = {}, revision = 4) {
  const { skills = [], domains = [], removed = [] } = over;
  return {
    profile: { revision, values: { skills, domains } },
    removed: { skills: removed, domains: [] },
  } satisfies MyTerms;
}

const failure = (reason: string, status = 409) =>
  new HttpFailure(new Response(null, { status }), {
    error: {
      code: -32009,
      message: 'PRIVATE SERVER TEXT',
      data: { code: 'CONFLICT', httpStatus: status, reason },
    },
  });

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Page params={{}} />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

beforeEach(() => {
  vi.resetAllMocks();
  requests.listTerms.mockResolvedValue({
    skills: ['excel', 'nursing', 'python', 'sql'],
    domains: ['banking', 'finance'],
  });
  requests.addTerm.mockResolvedValue({});
  requests.removeTerm.mockResolvedValue({});
});

it('says what’s shared, what isn’t checked, and that CVs aren’t read yet', async () => {
  requests.getMine.mockResolvedValue(mine());
  open();
  expect(await screen.findByText(/used to rank experts for projects/)).toBeVisible();
  expect(screen.getByText(/Aptura doesn't check it/)).toBeVisible();
  expect(screen.getByText(/health, care, legal matters or private life/)).toBeVisible();
  expect(screen.getByText(/CV reading isn't available yet/)).toBeVisible();
  expect(screen.getAllByText("You haven't added any yet.")).toHaveLength(2);
  expect(screen.getByRole('heading', { name: 'Fields' })).toBeVisible();
  const page = document.body.textContent ?? '';
  expect(page).not.toMatch(/domain|score|retry|reading your cv|try reading/i);
});

it('adds a known term, tidying up what was typed, and shows what’s saved', async () => {
  const user = userEvent.setup();
  requests.getMine
    .mockResolvedValueOnce(mine())
    .mockResolvedValue(mine({ skills: [term('sql')] }, 5));
  open();
  const input = await screen.findByLabelText('Add a skill');
  await user.type(input, '  SQL ');
  await user.click(screen.getByRole('button', { name: 'Add skill' }));
  expect(await screen.findByText('Added sql.')).toBeVisible();
  expect(requests.addTerm).toHaveBeenCalledExactlyOnceWith({
    field: 'skills',
    tag: 'sql',
    shown: 'none',
    expectedRevision: 4,
  });
  const skills = within(screen.getByRole('region', { name: 'Skills' }));
  expect(await skills.findByText('Added by you, not checked by Aptura')).toBeVisible();
  expect(input).toHaveValue('');
  expect(requests.getMine).toHaveBeenCalledTimes(2);

  await user.type(input, 'sql{Enter}');
  expect(await screen.findByText("You've already added that skill.")).toBeVisible();
  expect(requests.addTerm).toHaveBeenCalledTimes(1);
});

it('doesn’t send anything that isn’t on the list', async () => {
  const user = userEvent.setup();
  requests.getMine.mockResolvedValue(mine());
  open();
  // A skill isn't a field.
  await user.type(await screen.findByLabelText('Add a field'), 'sql{Enter}');
  expect(await screen.findByText('Choose a field from the list.')).toBeVisible();
  expect(screen.getByLabelText('Add a field')).toHaveFocus();
  expect(requests.addTerm).not.toHaveBeenCalled();
});

it('keeps unknown and removed terms apart, and adds only the one chosen', async () => {
  const user = userEvent.setup();
  requests.getMine.mockResolvedValue(
    mine({
      skills: [term('python'), term('excel', 'unknown'), term('old term', 'unknown')],
      removed: [term('sql')],
    }),
  );
  open();
  const unknown = within(
    await screen.findByRole('region', { name: 'Skills already on your profile' }),
  );
  expect(unknown.getByText(/aren't shared in your profile or used for ranking/)).toBeVisible();
  expect(unknown.queryByText('python')).toBeNull();
  // There's no button for a term that can't be added.
  expect(unknown.getByText('Not on our list')).toBeVisible();
  expect(unknown.getAllByRole('button')).toHaveLength(1);
  const removed = within(screen.getByRole('region', { name: 'Skills you removed' }));
  expect(removed.getByText('Only you can see these here.')).toBeVisible();

  await user.click(unknown.getByRole('button', { name: 'Add excel as mine' }));
  await screen.findByText('Added excel.');
  await user.click(removed.getByRole('button', { name: 'Add sql again' }));
  await screen.findByText('Added sql.');
  await user.click(screen.getByRole('button', { name: 'Remove python' }));
  await screen.findByText('Removed python.');
  const input = { field: 'skills', expectedRevision: 4 };
  expect(requests.addTerm.mock.calls).toEqual([
    [{ ...input, tag: 'excel', shown: 'unknown' }],
    [{ ...input, tag: 'sql', shown: 'removed' }],
  ]);
  expect(requests.removeTerm.mock.calls).toEqual([[{ ...input, tag: 'python' }]]);
});

it('says what state a typed term was shown in', async () => {
  const user = userEvent.setup();
  requests.getMine.mockResolvedValue(
    mine({ skills: [term('excel', 'unknown')], removed: [term('sql')] }),
  );
  open();
  const input = await screen.findByLabelText('Add a skill');
  for (const [tag, shown] of [
    ['excel', 'unknown'],
    ['sql', 'removed'],
    ['nursing', 'none'],
  ] as const) {
    await user.type(input, `${tag}{Enter}`);
    await screen.findByText(`Added ${tag}.`);
    expect(requests.addTerm).toHaveBeenLastCalledWith(expect.objectContaining({ tag, shown }));
  }
});

it.each([
  [failure('stale_state'), /changed since you opened it, so nothing was saved/],
  [failure('unknown_term', 400), /Choose a skill or field from the list/],
  [failure('too_many_terms'), /That list is full/],
  [failure('profile_unavailable', 503), /unavailable right now/],
  [failure('rate_limited', 429), /Too many attempts/],
  [new TypeError('PRIVATE NETWORK TEXT'), /couldn't tell if that was saved/],
])('after a failure, keeps what was typed and loads what’s saved now (%#)', async (error, text) => {
  const user = userEvent.setup();
  requests.getMine.mockResolvedValueOnce(mine()).mockResolvedValue(mine({}, 9));
  requests.addTerm.mockRejectedValueOnce(error);
  open();
  const input = await screen.findByLabelText('Add a skill');
  await user.type(input, 'sql');
  await user.click(screen.getByRole('button', { name: 'Add skill' }));
  expect(await screen.findByText(text)).toBeVisible();
  expect(document.body.textContent).not.toContain('PRIVATE');
  expect(screen.queryByText('Added sql.')).toBeNull();
  expect(input).toHaveValue('sql');
  await waitFor(() => expect(requests.getMine).toHaveBeenCalledTimes(2));

  // The next try uses the new revision.
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Add skill' })).not.toHaveAttribute('aria-disabled'),
  );
  await user.click(screen.getByRole('button', { name: 'Add skill' }));
  await screen.findByText('Added sql.');
  expect(requests.addTerm).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedRevision: 9 }),
  );
});

it('stops changes until it can load what’s saved now', async () => {
  const user = userEvent.setup();
  requests.getMine
    .mockResolvedValueOnce(mine({ skills: [term('sql')] }))
    .mockRejectedValueOnce(failure('internal_error', 500))
    .mockResolvedValue(mine({}, 5));
  open();
  await user.click(await screen.findByRole('button', { name: 'Remove sql' }));
  expect(await screen.findByText(/you can't make changes right now/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Remove sql' }));
  await user.type(screen.getByLabelText('Add a skill'), 'excel{Enter}');
  expect(requests.removeTerm).toHaveBeenCalledTimes(1);
  expect(requests.addTerm).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Reload' }));
  await waitFor(() => expect(screen.queryByText(/you can't make changes right now/)).toBeNull());
  expect(screen.queryByRole('button', { name: 'Remove sql' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add skill' }));
  await screen.findByText('Added excel.');
});

it('sends one change at a time, and moves focus if the button that was used goes away', async () => {
  const user = userEvent.setup();
  requests.getMine
    .mockResolvedValueOnce(mine({ skills: [term('python'), term('sql')] }))
    .mockResolvedValue(mine({ skills: [term('python')] }, 5));
  let finish: (value: unknown) => void = () => {};
  requests.removeTerm.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  open();
  await user.click(await screen.findByRole('button', { name: 'Remove sql' }));
  await user.click(screen.getByRole('button', { name: 'Remove python' }));
  expect(requests.removeTerm).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Remove sql' }));
  expect(requests.removeTerm).toHaveBeenCalledTimes(1);
  finish({});
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove sql' })).toBeNull());
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: 'Your skills and fields' })).toHaveFocus(),
  );
});

it('shows a clear error if it can’t load, and tries again', async () => {
  const user = userEvent.setup();
  requests.getMine
    .mockRejectedValueOnce(failure('internal_error', 500))
    .mockResolvedValue(mine({ skills: [term('sql')] }));
  open();
  expect(await screen.findByText("We couldn't load your profile")).toBeVisible();
  expect(document.body.textContent).not.toContain('PRIVATE');
  await user.click(screen.getByRole('button', { name: /try again/i }));
  expect(await screen.findByRole('button', { name: 'Remove sql' })).toBeVisible();
});
