// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { AccessGate } from '../pipeline/access';
import { accessStore } from '../pipeline/details-access';
import Page from './profile.page';
import type { MyTerms } from './term-picker';

const requests = vi.hoisted(() => ({
  getMine: vi.fn(),
  listTerms: vi.fn(),
  addTerm: vi.fn(),
  removeTerm: vi.fn(),
  cvReview: vi.fn(),
}));

/** What another strand puts in the page's slot. Nothing, unless a test says so. */
const slot = vi.hoisted(() => ({ Content: null as null | (() => ReactNode) }));
vi.mock('../../slots', () => ({ PageSlot: () => (slot.Content ? <slot.Content /> : null) }));
vi.mock('../../router', () => {
  const rpc = {
    profiles: {
      getMine: { query: requests.getMine },
      listTerms: { query: requests.listTerms },
      addTerm: { mutate: requests.addTerm },
      removeTerm: { mutate: requests.removeTerm },
      cvReview: { query: requests.cvReview },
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

let client: QueryClient;

function open() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Page params={{}} />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

beforeEach(() => {
  vi.resetAllMocks();
  slot.Content = null;
  requests.listTerms.mockResolvedValue({
    skills: ['excel', 'nursing', 'python', 'sql'],
    domains: ['banking', 'finance'],
  });
  requests.addTerm.mockResolvedValue({});
  requests.removeTerm.mockResolvedValue({});
  // Reading CVs is off by default.
  requests.cvReview.mockResolvedValue({
    state: 'off',
    reason: null,
    isDemo: false,
    isPartial: false,
    revision: 0,
    suggestions: [],
  });
});

it('says what’s shared, what isn’t checked, and that CVs aren’t read yet', async () => {
  requests.getMine.mockResolvedValue(mine());
  open();
  expect(await screen.findByText(/used to rank experts for projects/)).toBeVisible();
  expect(screen.getByText(/Aptura doesn't check it/)).toBeVisible();
  expect(screen.getByText(/health, care, legal matters or private life/)).toBeVisible();
  expect(await screen.findByText(/CV reading isn't available yet/)).toBeVisible();
  expect(screen.getAllByText("You haven't added any yet.")).toHaveLength(2);
  expect(screen.getByRole('heading', { name: 'Fields' })).toBeVisible();
  const page = document.body.textContent ?? '';
  expect(page).not.toMatch(/domain|score|retry|reading your cv|try reading/i);
});

it('shows terms the way the list says, but still sends and checks the stored term', async () => {
  const user = userEvent.setup();
  requests.listTerms.mockResolvedValue({
    skills: ['clinical trials', 'python', 'sql'],
    domains: ['finance'],
    labels: {
      'clinical trials': 'Clinical trials',
      python: 'Python',
      sql: 'SQL',
      finance: 'Finance',
    },
  });
  requests.getMine
    .mockResolvedValueOnce(mine({ skills: [term('clinical trials')], removed: [term('python')] }))
    .mockResolvedValue(mine({ skills: [term('clinical trials'), term('sql')] }, 5));
  open();
  const skills = within(await screen.findByRole('region', { name: 'Skills' }));
  expect(await skills.findByText('Clinical trials')).toBeVisible();
  expect(skills.getByRole('button', { name: 'Remove Clinical trials' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add Python again' })).toBeVisible();
  expect(document.body.textContent).not.toContain('clinical trials');
  const listed = [...document.querySelectorAll('datalist option')].map((option) =>
    option.getAttribute('value'),
  );
  expect(listed).toEqual(expect.arrayContaining(['Python', 'SQL', 'Finance']));

  // Choosing "SQL" from the list sends the stored term, and the message shows the label.
  await user.type(screen.getByLabelText('Add a skill'), 'SQL{Enter}');
  expect(await screen.findByText('Added SQL.')).toBeVisible();
  expect(requests.addTerm).toHaveBeenCalledExactlyOnceWith({
    field: 'skills',
    tag: 'sql',
    shown: 'none',
    expectedRevision: 4,
  });
  expect(await skills.findByText('SQL')).toBeVisible();
  // The privacy wording doesn't change.
  expect(screen.getByText(/health, care, legal matters or private life/)).toBeVisible();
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

it.each([
  ['skill', true],
  ['skill', false],
  ['field', true],
  ['field', false],
] as const)(
  'locks both term lists while saving a %s and keeps newer text (success %s)',
  async (word, success) => {
    const user = userEvent.setup();
    const other = word === 'skill' ? 'field' : 'skill';
    requests.getMine.mockResolvedValue(mine());
    let finish: (value: unknown) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    requests.addTerm.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
    );
    open();
    const input = await screen.findByLabelText(`Add a ${word}`);
    const otherInput = screen.getByLabelText(`Add a ${other}`);
    const typed = word === 'skill' ? 'sql' : 'finance';
    await user.type(input, `${typed}{Enter}`);
    await waitFor(() => expect(requests.addTerm).toHaveBeenCalledTimes(1));
    const picker = screen.getByRole('region', { name: 'Your skills and fields' });
    expect(picker).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: `Add ${other}` })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.type(otherInput, `${other === 'skill' ? 'python' : 'banking'}{Enter}`);
    await user.click(screen.getByRole('button', { name: `Add ${other}` }));
    expect(requests.addTerm).toHaveBeenCalledTimes(1);
    await user.type(input, ' later');
    expect(screen.getByText(/You can keep typing, but you can't add or remove/)).toBeVisible();
    if (success) await act(async () => finish({}));
    else await act(async () => fail(failure('unknown_term', 400)));
    await waitFor(() => expect(picker).not.toHaveAttribute('aria-busy', 'true'));
    expect(input).toHaveValue(`${typed} later`);
    expect(otherInput).toHaveValue(other === 'skill' ? 'python' : 'banking');
    expect(
      screen.getByText(success ? `Added ${typed}.` : 'Choose a skill or field from the list.'),
    ).toBeVisible();
    expect(screen.queryByText(/You can keep typing/)).toBeNull();
  },
);

/** No saved term, and no picker, may stay on the page once access may be lost. */
async function expectLost() {
  expect(await screen.findByText("You can't open your profile right now")).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Your skills and fields' })).toBeNull();
  const page = document.body.textContent ?? '';
  expect(page).not.toMatch(/python|banking/);
  expect(page).not.toContain('PRIVATE');
}

/** Each of these may mean access was lost. */
const LOST = [
  { reason: 'not_allowed', status: 401 },
  { reason: 'not_allowed', status: 403 },
  { reason: 'not_allowed', status: 404 },
  { reason: 'not_allowed', status: 410 },
  { reason: 'expired', status: 412 },
  { reason: 'account_blocked', status: 412 },
];

it.each(LOST)(
  'hides and clears saved terms that are already shown when a reload gets $status $reason, then retries fresh',
  async ({ reason, status }) => {
    const user = userEvent.setup();
    requests.listTerms.mockResolvedValue({ skills: ['sql'], domains: ['finance'] });
    requests.getMine
      .mockResolvedValueOnce(mine({ skills: [term('python')], domains: [term('banking')] }))
      .mockRejectedValueOnce(failure(reason, status))
      .mockResolvedValue(mine({ skills: [term('sql')] }, 7));
    open();
    expect(await screen.findByRole('button', { name: 'Remove python' })).toBeVisible();
    await user.type(screen.getByLabelText('Add a skill'), 'sql{Enter}');
    await expectLost();
    expect(requests.listTerms).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Load my skills again' }));
    expect(await screen.findByRole('button', { name: 'Remove sql' })).toBeVisible();
    expect(document.body.textContent).not.toMatch(/python|banking/);
    // A fresh start reads both again, rather than reusing anything from before.
    expect(requests.getMine).toHaveBeenCalledTimes(3);
    expect(requests.listTerms).toHaveBeenCalledTimes(2);
  },
);

it.each(LOST)(
  'hides the section when the term list gets $status $reason, and can try again',
  async ({ reason, status }) => {
    const user = userEvent.setup();
    requests.getMine.mockResolvedValue(mine({ skills: [term('python')] }));
    requests.listTerms
      .mockRejectedValueOnce(failure(reason, status))
      .mockResolvedValue({ skills: ['python'], domains: ['finance'] });
    open();
    await expectLost();
    await user.click(screen.getByRole('button', { name: 'Load my skills again' }));
    expect(await screen.findByRole('button', { name: 'Remove python' })).toBeVisible();
    expect(requests.listTerms).toHaveBeenCalledTimes(2);
  },
);

it('stays hidden if a reply that started before the refusal arrives late', async () => {
  let late: (value: unknown) => void = () => undefined;
  requests.getMine.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
  requests.listTerms.mockRejectedValueOnce(failure('not_allowed', 403));
  open();
  await expectLost();
  await act(async () => late(mine({ skills: [term('python')], domains: [term('banking')] })));
  await expectLost();
  expect(requests.getMine).toHaveBeenCalledTimes(1);
});

/** The Pipeline section, as it is built: its own gate around private details. */
function PipelineSection() {
  return (
    <AccessGate title="Could not load your details" message="You can no longer see these.">
      <p>PIPELINE DETAILS 07700 900123</p>
    </AccessGate>
  );
}

/** Every private section on the page has gone, and nothing private is left anywhere. */
async function expectAllHidden() {
  await waitFor(() => expect(document.body.textContent).not.toContain('PIPELINE DETAILS'));
  expect(screen.queryByRole('region', { name: 'Your skills and fields' })).toBeNull();
  expect(screen.queryByText(/CV reading isn't available yet/)).toBeNull();
  const page = document.body.textContent ?? '';
  expect(page).not.toMatch(/python|banking|07700/);
  expect(page).not.toContain('PRIVATE');
}

it('hides the skills, fields and CV sections when the Pipeline section is refused', async () => {
  const user = userEvent.setup();
  slot.Content = PipelineSection;
  requests.getMine.mockResolvedValue(
    mine({ skills: [term('python')], domains: [term('banking')] }),
  );
  open();
  expect(await screen.findByRole('button', { name: 'Remove python' })).toBeVisible();
  expect(await screen.findByText(/CV reading isn't available yet/)).toBeVisible();
  expect(screen.getByText(/PIPELINE DETAILS/)).toBeVisible();

  // What the Pipeline section does when one of its own reads is refused.
  act(() => accessStore(client).close());
  await expectAllHidden();
  // Each section keeps its own message and Retry.
  expect(screen.getByText("You can't open your profile right now")).toBeVisible();
  expect(screen.getByText('Could not load your details')).toBeVisible();
  // Only one button on the page says "Try again", so it's always clear which one is which.
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);

  // Retry starts that section again from fresh reads, and leaves the other one hidden.
  await user.click(screen.getByRole('button', { name: 'Load my skills again' }));
  expect(await screen.findByRole('button', { name: 'Remove python' })).toBeVisible();
  expect(document.body.textContent).not.toContain('PIPELINE DETAILS');
  expect(requests.getMine).toHaveBeenCalledTimes(2);
  expect(requests.cvReview).toHaveBeenCalledTimes(2);
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/PIPELINE DETAILS/)).toBeVisible();
});

it.each(LOST)(
  'hides the Pipeline and CV sections when saved terms get $status $reason',
  async ({ reason, status }) => {
    const user = userEvent.setup();
    slot.Content = PipelineSection;
    requests.getMine
      .mockResolvedValueOnce(mine({ skills: [term('python')], domains: [term('banking')] }))
      .mockRejectedValueOnce(failure(reason, status))
      .mockResolvedValue(mine());
    open();
    expect(await screen.findByRole('button', { name: 'Remove python' })).toBeVisible();
    expect(screen.getByText(/PIPELINE DETAILS/)).toBeVisible();
    await user.type(screen.getByLabelText('Add a skill'), 'sql{Enter}');
    await expectAllHidden();
  },
);

it('hides the Pipeline section and saved terms when CV suggestions are refused', async () => {
  slot.Content = PipelineSection;
  requests.getMine.mockResolvedValue(
    mine({ skills: [term('python')], domains: [term('banking')] }),
  );
  requests.cvReview.mockRejectedValue(failure('not_allowed', 403));
  open();
  await expectAllHidden();
  expect(await screen.findByText("You can't open your profile right now")).toBeVisible();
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
