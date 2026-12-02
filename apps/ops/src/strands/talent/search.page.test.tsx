// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { account } from '../../test/network';
import type { SearchOptions } from './search-filters';
import {
  DANA,
  OMAR,
  PRIVATE,
  PROJECT_A,
  PROJECT_B,
  Refused,
  STAFFING_LINK,
  STAFFING_NOTE,
  deferred,
  expectNoAccess,
  expectStaffingNote,
  openApp,
  ordinaryErrors,
  refusals,
  reload,
  staffingHref,
  staffingReplies,
  startReload,
  type Handler,
} from './talent-test-support';

const TEST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const options: SearchOptions = {
  skills: ['excel', 'python', 'sql'],
  domains: ['banking', 'finance'],
  assessments: [{ id: TEST_ID, title: 'Modelling test' }],
  projects: [
    { id: PROJECT_A, name: 'First project' },
    { id: PROJECT_B, name: 'Second project' },
  ],
  more: { assessments: false, projects: false },
  tiers: [
    { value: 'restaff_priority', label: 'Re-staff priority' },
    { value: 'eligible', label: 'Eligible' },
  ],
};

const person = (over: Record<string, unknown> = {}) => ({
  expertId: DANA,
  name: 'Dana Voss',
  poolStatus: 'active',
  reasons: [],
  ...over,
});
const page = (rows: unknown[] = [person()], over: Record<string, unknown> = {}) => ({
  rows,
  nextCursor: null,
  partial: false,
  ...over,
});

const NONE = {
  skills: { terms: [], match: 'any' },
  domains: { terms: [], match: 'any' },
  projects: { ids: [], match: 'any' },
  score: null,
  includeBlocked: false,
  limit: 25,
};

async function open(over: Record<string, Handler> = {}) {
  const user = userEvent.setup();
  const app = openApp('/search', {
    'search.options': () => options,
    'search.run': () => page(),
    'matching.listProjects': () => ({
      projects: [
        { id: PROJECT_A, name: 'Next project', status: 'active' },
        { id: PROJECT_B, name: 'Later project', status: 'draft' },
      ],
      more: false,
    }),
    ...over,
  });
  await screen.findByRole('heading', { name: 'Filters' });
  const run = () => user.click(screen.getByRole('button', { name: 'Search' }));
  const add = (word: 'skill' | 'field', text: string) =>
    user.type(screen.getByLabelText(`Add a ${word}`), `${text}{Enter}`);
  const choose = async (name: string) => {
    await screen.findByRole('option', { name });
    await user.selectOptions(screen.getByLabelText('Next project'), name);
  };
  return { ...app, user, run, add, choose };
}

it('sends every filter, and shows each reason without a match score', async () => {
  const { user, run, add, sent } = await open({
    'search.run': () =>
      page([
        person({
          reasons: [
            {
              filter: 'skill',
              label: 'sql',
              detail: 'Added by the expert, not checked by Aptura',
            },
            { filter: 'score', label: 'Modelling test', detail: '84 out of 100, passed' },
            { filter: 'project', label: 'First project', detail: 'Completed' },
          ],
        }),
      ]),
  });
  expect(screen.getByRole('heading', { name: 'Search', level: 1 })).toBeVisible();
  expect(screen.getByText(/nobody gets a match score/)).toBeVisible();
  expect(screen.getByText(/Aptura hasn't checked them/)).toBeVisible();
  expect(screen.getByText(/can't match those filters/)).toBeVisible();
  expect(sent('search.run')).toEqual([]);

  await add('skill', '  SQL ');
  // Any or all only matters with more than one.
  expect(screen.queryByLabelText('Match these skills')).toBeNull();
  await add('skill', 'python');
  await user.selectOptions(screen.getByLabelText('Match these skills'), 'all');
  await add('field', 'finance');
  await user.selectOptions(screen.getByLabelText('Test'), 'Modelling test');
  await user.type(screen.getByLabelText(/^Lowest score/), '72.5');
  await user.selectOptions(screen.getByLabelText('Add a project'), 'First project');
  await user.selectOptions(screen.getByLabelText('Add a project'), 'Second project');
  await user.selectOptions(screen.getByLabelText('Match these projects'), 'all');
  await user.click(screen.getByLabelText('Include people who are blocked'));
  await run();

  const row = (await screen.findByRole('link', { name: 'Dana Voss' })).closest('li');
  expect(sent('search.run')).toEqual([
    {
      skills: { terms: ['sql', 'python'], match: 'all' },
      domains: { terms: ['finance'], match: 'any' },
      projects: { ids: [PROJECT_A, PROJECT_B], match: 'all' },
      score: { assessmentId: TEST_ID, minimum: 72.5 },
      includeBlocked: true,
      limit: 25,
    },
  ]);
  const why = within(row as HTMLElement).getByRole('list', { name: 'Why Dana Voss matched' });
  expect(why).toHaveTextContent('Skill: sqlAdded by the expert, not checked by Aptura');
  expect(why).toHaveTextContent('Past score: Modelling test84 out of 100, passed');
  expect(why).toHaveTextContent('Past project: First projectCompleted');
  expect(within(row as HTMLElement).getByRole('link')).toHaveAttribute(
    'href',
    `/profiles/experts/${DANA}`,
  );
  expect(screen.getByText('1 match found. Everyone has been searched.')).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Results' })).toHaveFocus();
  expect(document.body.textContent).not.toMatch(/\b(domains?|credentials?|cv)\b/i);
});

it('can search everyone, and labels active, paused and blocked people', async () => {
  const { run, sent } = await open({
    'search.run': () =>
      page([
        person(),
        person({ expertId: OMAR, name: 'Omar Field', poolStatus: 'paused' }),
        person({ expertId: PROJECT_A, name: 'Bo Reed', poolStatus: 'blocked' }),
      ]),
  });
  expect(
    screen.getByText("They're marked. Active and paused people are always included."),
  ).toBeVisible();
  await run();
  for (const [name, label] of [
    ['Dana Voss', 'Pool: Active'],
    ['Omar Field', 'Pool: Paused'],
    ['Bo Reed', 'Pool: Blocked'],
  ] as const) {
    const row = (await screen.findByRole('link', { name })).closest('li') as HTMLElement;
    expect(within(row).getByText(label)).toBeVisible();
    expect(row.textContent).toBe(`${name}${label}`);
  }
  // Only the sentence saying that results don't prove this may mention it.
  const text = (document.body.textContent ?? '').replace(
    "Being in the results doesn't mean someone can be used for a project.",
    '',
  );
  expect(text).not.toMatch(
    /\b(can|can't|can’t|cannot|can never) (ever )?be (staffed|used|assigned) (for|to|on)\b/i,
  );
  expect(sent('search.run')).toEqual([NONE]);
});

it('can use any test, and needs a real score', async () => {
  const { user, run, sent } = await open();
  await user.selectOptions(screen.getByLabelText('Test'), 'Any test');
  const minimum = screen.getByLabelText(/^Lowest score/);
  for (const value of ['', '-1', '100.5', '101', '1e1', '7.123', 'high']) {
    fireEvent.change(minimum, { target: { value } });
    await run();
    expect(screen.getByText('Enter a score from 0 to 100.')).toBeVisible();
  }
  expect(sent('search.run')).toEqual([]);
  fireEvent.change(minimum, { target: { value: '0' } });
  await run();
  await screen.findByText('Dana Voss');
  expect(sent('search.run')).toEqual([{ ...NONE, score: { assessmentId: null, minimum: 0 } }]);
});

it('only accepts listed terms, no repeats and 20 filters', async () => {
  const skills = Array.from({ length: 21 }, (_, n) => `skill ${n}`);
  const { user, add, run, sent } = await open({
    'search.options': () => ({
      ...options,
      skills,
      more: { assessments: true, projects: true },
    }),
  });
  expect(screen.getByText('Only the 200 newest tests are listed.')).toBeVisible();
  expect(screen.getByText(/Only the 200 newest projects/)).toBeVisible();
  await add('skill', 'made-up');
  expect(screen.getByText('Choose a skill from the list.')).toBeVisible();
  await user.clear(screen.getByLabelText('Add a skill'));
  await add('field', 'skill 1');
  expect(screen.getByText('Choose a field from the list.')).toBeVisible();
  await user.clear(screen.getByLabelText('Add a field'));
  for (const skill of skills.slice(0, 20)) {
    fireEvent.change(screen.getByLabelText('Add a skill'), { target: { value: skill } });
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }));
  }
  expect(await screen.findByText(/You can use up to 20/)).toBeVisible();
  expect(screen.getByLabelText('Add a project')).toBeDisabled();
  await add('skill', 'skill 20');
  expect(screen.getByText('Remove something to add another skill.')).toBeVisible();
  await user.clear(screen.getByLabelText('Add a skill'));
  await add('skill', 'skill 0');
  expect(screen.getByText("You've already added that skill.")).toBeVisible();
  await user.clear(screen.getByLabelText('Add a skill'));

  await user.click(screen.getByRole('button', { name: 'Remove skill 0' }));
  expect(screen.queryByText(/You can use up to 20/)).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
  await run();
  await screen.findByText('Dana Voss');
  expect((sent('search.run')[0]?.skills as { terms: string[] }).terms).toHaveLength(19);
});

it('says nobody matches only after searching everyone from the start', async () => {
  const none = 'No experts match these filters';
  const { user, run, handlers, sent } = await open({
    'search.run': () => page([], { nextCursor: 'next-1', partial: true }),
  });
  await run();
  expect(
    await screen.findByText(/No matches found so far, but not everyone has been searched/),
  ).toBeVisible();
  expect(screen.getByText(/stopped early/)).toBeVisible();
  expect(screen.getByText(/the search can miss them/)).toBeVisible();
  expect(screen.queryByText(none)).toBeNull();

  handlers['search.run'] = () => new Refused('bad_request', 400);
  await user.click(screen.getByRole('button', { name: 'Keep searching' }));
  expect(await screen.findByText("We couldn't finish this search")).toBeVisible();
  expect(screen.queryByText(none)).toBeNull();
  expect(document.body.textContent).not.toContain(PRIVATE);

  handlers['search.run'] = () => page([]);
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(none)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Keep searching|Show more/ })).toBeNull();
  // Trying again continues from the same place.
  expect(sent('search.run').map(({ cursor }) => cursor)).toEqual([undefined, 'next-1', 'next-1']);
});

it('doesn’t say nobody matches if the first request fails', async () => {
  const { run, user, handlers } = await open({
    'search.run': () => new Refused('unknown_term', 400),
  });
  await run();
  expect(await screen.findByText(/One of these filters can't be used/)).toBeVisible();
  expect(screen.getByText("The search didn't finish.")).toBeVisible();
  expect(screen.queryByText(/No experts match|No matches found/)).toBeNull();
  handlers['search.run'] = () => page();
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Dana Voss')).toBeVisible();
});

it('adds more matches, never repeats anyone, and starts again if the search is too old', async () => {
  const { user, run, handlers, sent } = await open({
    'search.run': ({ cursor }) =>
      cursor === undefined
        ? page([person()], { nextCursor: 'next-1' })
        : page([person(), person({ expertId: OMAR, name: 'Omar Field' })], {
            nextCursor: 'next-2',
          }),
  });
  await run();
  expect(await screen.findByText('1 match found so far. There may be more.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('Omar Field')).toBeVisible();
  expect(screen.getAllByText('Dana Voss')).toHaveLength(1);

  handlers['search.run'] = () => new Refused('results_changed');
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText(/too old to continue/)).toBeVisible();
  handlers['search.run'] = () => page([person({ name: 'New Person' })]);
  await user.click(screen.getByRole('button', { name: 'Search again' }));
  expect(await screen.findByText('New Person')).toBeVisible();
  expect(screen.queryByText('Omar Field')).toBeNull();
  expect(sent('search.run').map(({ cursor }) => cursor)).toEqual([
    undefined,
    'next-1',
    'next-2',
    undefined,
  ]);
});

it.each(['skill', 'field'] as const)(
  'won’t search until a typed %s is added or cleared',
  async (word) => {
    const { user, run, add, sent } = await open();
    const input = screen.getByLabelText(`Add a ${word}`);
    await user.type(input, word === 'skill' ? 'python' : 'finance');
    await run();
    expect(screen.getByText(`Add this ${word}, or clear the box.`)).toBeVisible();
    expect(input).toHaveFocus();
    expect(sent('search.run')).toEqual([]);

    // Clear filters clears the box and its error too.
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(input).toHaveValue('');
    expect(screen.queryByText(`Add this ${word}, or clear the box.`)).toBeNull();
    await add(word, word === 'skill' ? 'python' : 'finance');
    await run();
    expect(await screen.findByText('Dana Voss')).toBeVisible();
    expect(sent('search.run')).toHaveLength(1);
  },
);

it('can start again if the server refuses to continue a search', async () => {
  const { user, run, handlers, sent } = await open({
    'search.run': () => page([person()], { nextCursor: 'next-1' }),
  });
  await run();
  await screen.findByText('Dana Voss');
  handlers['search.run'] = () => new Refused('invalid_input', 400);
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText(/can't be continued/)).toBeVisible();
  expect(screen.queryByText(/One of these filters/)).toBeNull();
  handlers['search.run'] = () => page([person({ name: 'New Person' })]);
  await user.click(screen.getByRole('button', { name: 'Search again' }));
  expect(await screen.findByText('New Person')).toBeVisible();
  expect(sent('search.run').map(({ cursor }) => cursor)).toEqual([undefined, 'next-1', undefined]);
});

it.each([
  [403, 'wrong_role', "You don't have access to this"],
  [403, 'wrong_site', "You don't have access to this"],
  [403, '', "You don't have access to this"],
  [401, 'unrecognized', "You don't have access to this"],
  [500, 'internal_error', 'Something went wrong. Please try again.'],
] as const)('handles a search page returning %s %s', async (status, reason, message) => {
  const { user, run, handlers, sent } = await open({
    'search.run': () => page([person()], { nextCursor: 'next-1' }),
  });
  await run();
  await screen.findByText('Dana Voss');
  handlers['search.run'] = () => new Refused(reason, status);
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText(message)).toBeVisible();
  if (status === 500) {
    expect(screen.getByText('Dana Voss')).toBeVisible();
    expect(screen.getByText('1 match found so far. There may be more.')).toBeVisible();
  } else {
    expect(screen.queryByText('Dana Voss')).toBeNull();
    expect(screen.queryByText(/match found so far/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    handlers['search.run'] = () => page([]);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('heading', { name: 'Filters' });
    await run();
    await screen.findByText('No experts match these filters');
    expect(sent('search.run').map(({ cursor }) => cursor)).toEqual([
      undefined,
      'next-1',
      undefined,
    ]);
  }
});

it('ignores a late result from before an access failure', async () => {
  const late = deferred<unknown>();
  const { run, handlers, user, sent } = await open({ 'search.run': () => late.promise });
  await run();
  await waitFor(() => expect(sent('search.run')).toHaveLength(1));
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  handlers['search.run'] = () => new Refused('wrong_site', 403);
  await run();
  await screen.findByText("You don't have access to this");
  await act(async () => late.resolve(page()));
  expect(screen.queryByText('Dana Voss')).toBeNull();
  expect(screen.getByText("You don't have access to this")).toBeVisible();
});

const privateText = [
  'Dana Voss',
  'Next project',
  'Modelling test',
  'First project',
  '1 match',
  STAFFING_NOTE,
  STAFFING_LINK,
  staffingHref(PROJECT_A),
];

it.each(
  [
    ['matching.listProjects', 'search-projects', true],
    ['matching.listProjects', 'search-projects', false],
    ['search.options', 'search-options', false],
  ].flatMap(([name, key, isFirstLoad]) =>
    refusals.map(
      (reply) =>
        [
          String(name),
          String(key),
          Boolean(isFirstLoad),
          reply.status,
          reply.reason,
          reply,
        ] as const,
    ),
  ),
)(
  'clears everything when %s (%s, first load %s) gets %s %s with names showing',
  async (name, key, isFirstLoad, _status, _reason, reply) => {
    const first = deferred<unknown>();
    const app = await open(isFirstLoad ? { [name]: () => first.promise } : {});
    await app.run();
    expect(await screen.findByText('Dana Voss')).toBeVisible();
    if (isFirstLoad) {
      await waitFor(() => expect(app.sent(name)).toHaveLength(1));
      await act(async () => first.resolve(reply));
    } else {
      await app.choose('Next project');
      expectStaffingNote(PROJECT_A);
      app.handlers[name] = () => reply;
      await reload(app, key);
    }
    await expectNoAccess(app, privateText);
  },
);

it.each(refusals)(
  'clears the note, link and results when more results are refused (%#)',
  async (reply) => {
    const app = await open({ 'search.run': () => page([person()], { nextCursor: 'next-1' }) });
    await app.run();
    await app.choose('Next project');
    expectStaffingNote(PROJECT_A);
    app.handlers['search.run'] = () => reply;
    await app.user.click(screen.getByRole('button', { name: 'Show more' }));
    await expectNoAccess(app, privateText);

    app.handlers['search.run'] = () => page();
    await app.user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('heading', { name: 'Filters' });
    // The project has to be chosen again.
    expectStaffingNote(null);
    await app.run();
    await screen.findByRole('option', { name: 'Next project' });
    expectStaffingNote(null);
  },
);

it('ignores a late page and late projects after another request is refused', async () => {
  const app = await open({ 'search.run': () => page([person()], { nextCursor: 'next-1' }) });
  await app.run();
  await screen.findByText('Dana Voss');
  await app.choose('Next project');
  expectStaffingNote(PROJECT_A);
  const [late, lateProjects] = [deferred<unknown>(), deferred<unknown>()];
  app.handlers['matching.listProjects'] = () => lateProjects.promise;
  void startReload(app, 'search-projects');
  await waitFor(() => expect(app.sent('matching.listProjects')).toHaveLength(2));
  app.handlers['search.run'] = () => late.promise;
  await app.user.click(screen.getByRole('button', { name: 'Show more' }));
  await waitFor(() => expect(app.sent('search.run')).toHaveLength(2));
  app.handlers['search.options'] = () => new Refused('wrong_role', 403);
  await reload(app, 'search-options');
  await expectNoAccess(app, privateText);
  await act(async () => {
    late.resolve(page([person({ expertId: OMAR, name: 'Omar Field' })]));
    lateProjects.resolve({
      projects: [{ id: PROJECT_A, name: 'Late project', status: 'active' }],
      more: false,
    });
  });
  await expectNoAccess(app, [...privateText, 'Omar Field', 'Late project']);
});

it('loads search again only after Try again proves access', async () => {
  const app = await open();
  await app.run();
  await screen.findByText('Dana Voss');
  app.handlers['search.options'] = () => new Refused('', 403);
  await reload(app, 'search-options');
  await expectNoAccess(app, privateText);
  const load = deferred<unknown>();
  app.handlers['search.options'] = () => load.promise;
  for (const reply of [...refusals, new Refused('internal_error', 500)]) {
    app.handlers['matching.listProjects'] = () => reply;
    await app.user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Try again' })).not.toHaveAttribute(
        'aria-disabled',
      ),
    );
    await expectNoAccess(app, privateText);
  }
  app.handlers['matching.listProjects'] = () => ({ projects: [], more: false });
  await app.user.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(app.sent('search.options')).toHaveLength(3));
  expect(document.body).not.toHaveTextContent('Modelling test');
  await act(async () => load.resolve(options));
  expect(await screen.findByRole('heading', { name: 'Filters' })).toBeVisible();
  // It starts again with no results.
  expect(screen.getByText('Choose some filters, or search everyone.')).toBeVisible();
  expect(app.sent('search.run')).toHaveLength(1);
});

it.each(
  (
    [
      ['search.options', 'search-options'],
      ['matching.listProjects', 'search-projects'],
    ] as const
  ).flatMap(([name, key]) =>
    ordinaryErrors.map(([why, reply]) => [name, why, key, reply] as const),
  ),
)('keeps the results, note and link when reloading %s gets %s', async (name, _why, key, reply) => {
  const app = await open();
  await app.run();
  await app.choose('Next project');
  expectStaffingNote(PROJECT_A);
  app.handlers[name] = reply;
  await reload(app, key);
  if (name === 'matching.listProjects') {
    expect(await screen.findByText("We couldn't load the projects")).toBeVisible();
  }
  expect(screen.getByText('Dana Voss')).toBeVisible();
  expect(screen.queryByText("You don't have access to this")).toBeNull();
  expectStaffingNote(PROJECT_A);
});

it.each(ordinaryErrors)(
  'keeps the results, note and link when more results get %s',
  async (_why, reply) => {
    const app = await open({ 'search.run': () => page([person()], { nextCursor: 'next-1' }) });
    await app.run();
    await app.choose('Next project');
    app.handlers['search.run'] = reply;
    await app.user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText("We couldn't finish this search")).toBeVisible();
    expect(screen.getByText('Dana Voss')).toBeVisible();
    expect(screen.queryByText("You don't have access to this")).toBeNull();
    expectStaffingNote(PROJECT_A);
  },
);

it.each(refusals)('shows nothing if the first load is refused (%#)', async (reply) => {
  const app = openApp('/search', { 'search.options': () => reply });
  await expectNoAccess(app, [...privateText, PRIVATE]);
});

it('goes to sign-in without showing search results when the session ends on page two', async () => {
  const { run, user, handlers } = await open({
    'search.run': () => page([person()], { nextCursor: 'next-1' }),
  });
  await run();
  await screen.findByText('Dana Voss');
  handlers['search.run'] = () => new Refused('signed_out', 401);
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByRole('button', { name: /sign in/i })).toBeVisible();
  expect(document.body).not.toHaveTextContent('Dana Voss');
  expect(screen.queryByRole('heading', { name: 'Results' })).toBeNull();
});

it.each(['Show more', 'Keep searching', 'Try again'])(
  'keeps keyboard focus in the results after %s',
  async (name) => {
    const { user, run, handlers } = await open({
      'search.run': () =>
        page([person()], { nextCursor: 'next-1', partial: name === 'Keep searching' }),
    });
    await run();
    await screen.findByText('Dana Voss');
    if (name === 'Try again') {
      handlers['search.run'] = () => new Refused('bad_request', 400);
      await user.click(screen.getByRole('button', { name: 'Show more' }));
      await screen.findByText("We couldn't finish this search");
    }
    const late = deferred<unknown>();
    handlers['search.run'] = () => late.promise;
    const results = screen.getByRole('region', { name: 'Results' });
    await user.click(screen.getByRole('button', { name }));
    expect(await screen.findByText('Searching…', { selector: 'p' })).toBeVisible();
    expect(results).toContainElement(document.activeElement as HTMLElement);
    await act(async () => late.resolve(page([person({ expertId: OMAR, name: 'Omar Field' })])));
    expect(await screen.findByText('Omar Field')).toBeVisible();
    expect(results).toContainElement(document.activeElement as HTMLElement);
  },
);

it('never stays stuck on searching after the browser’s Back button restores the page', async () => {
  const late = deferred<unknown>();
  const { run, handlers } = await open({ 'search.run': () => late.promise });
  await run();
  expect(await screen.findByText('Searching…', { selector: 'p' })).toBeVisible();
  act(() => window.dispatchEvent(new Event('pagehide')));
  expect(document.body).toHaveAttribute('data-private-covered');
  act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await waitFor(() => expect(document.body).not.toHaveAttribute('data-private-covered'));
  await screen.findByRole('heading', { name: 'Filters' });
  await act(async () => late.resolve(page()));
  expect(screen.queryByText('Dana Voss')).toBeNull();
  await waitFor(() =>
    expect(screen.queryByText('Searching…', { selector: 'p' })).not.toBeInTheDocument(),
  );
  handlers['search.run'] = () => page([person({ name: 'New Person' })]);
  await run();
  expect(await screen.findByText('New Person')).toBeVisible();
});

it('never stays stuck if the Back button restores a continued search', async () => {
  const late = deferred<unknown>();
  const { user, run, handlers } = await open({
    'search.run': () => page([person()], { nextCursor: 'next-1' }),
  });
  await run();
  await screen.findByText('Dana Voss');
  handlers['search.run'] = () => late.promise;
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('Searching…', { selector: 'p' })).toBeVisible();
  act(() => window.dispatchEvent(new Event('pagehide')));
  expect(document.body).toHaveAttribute('data-private-covered');
  act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await waitFor(() => expect(document.body).not.toHaveAttribute('data-private-covered'));
  await screen.findByRole('heading', { name: 'Filters' });
  await act(async () => late.resolve(page([person({ expertId: OMAR, name: 'Omar Field' })])));
  expect(screen.queryByText('Omar Field')).toBeNull();
  await waitFor(() =>
    expect(screen.queryByText('Searching…', { selector: 'p' })).not.toBeInTheDocument(),
  );
  handlers['search.run'] = () => page([person({ name: 'New Person' })]);
  await run();
  expect(await screen.findByText('New Person')).toBeVisible();
});

it('ignores a late search reply after leaving, and forgets the chosen project', async () => {
  const late = deferred<unknown>();
  const { router, run, choose, handlers } = await open({ 'search.run': () => late.promise });
  await run();
  await act(() => router.navigate({ to: '/jobs' }));
  await screen.findByRole('heading', { name: 'Jobs', level: 1 });
  await act(async () => late.resolve(page()));
  await act(() => router.navigate({ to: '/search' }));
  await screen.findByRole('heading', { name: 'Filters' });
  expect(screen.queryByText('Dana Voss')).toBeNull();

  handlers['search.run'] = () => page();
  await run();
  await choose('Next project');
  expectStaffingNote(PROJECT_A);
  await act(() => router.navigate({ to: '/jobs' }));
  await screen.findByRole('heading', { name: 'Jobs', level: 1 });
  await act(() => router.navigate({ to: '/search' }));
  await screen.findByRole('heading', { name: 'Filters' });
  expectStaffingNote(null);
  await run();
  await screen.findByRole('option', { name: 'Next project' });
  expectStaffingNote(null);
});

it('clears the results when a filter changes, and ignores a late reply', async () => {
  const late = deferred<unknown>();
  const { add, run, handlers, user } = await open();
  await run();
  await screen.findByText('Dana Voss');
  await add('skill', 'sql');
  expect(screen.queryByText('Dana Voss')).toBeNull();

  handlers['search.run'] = () => late.promise;
  await run();
  expect(await screen.findByText('Searching…', { selector: 'p' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(screen.queryByRole('button', { name: 'Remove sql' })).toBeNull();
  await act(async () => late.resolve(page()));
  expect(screen.queryByText('Dana Voss')).toBeNull();
  expect(screen.getByText('Choose some filters, or search everyone.')).toBeVisible();

  handlers['search.run'] = () => page([person({ name: 'New Person' })]);
  await run();
  expect(await screen.findByText('New Person')).toBeVisible();
});

it('keeps no filters or results after leaving, in storage, in the address or for another account', async () => {
  const { router, add, run, handlers } = await open();
  await add('skill', 'sql');
  await run();
  await screen.findByText('Dana Voss');
  expect(router.state.location.href).toBe('/search');
  const stored = [localStorage, sessionStorage].flatMap((storage) => Object.values(storage));
  expect(stored.join(' ')).not.toMatch(/sql|Dana/);

  await act(() => router.navigate({ to: '/jobs' }));
  await screen.findByRole('heading', { name: 'Jobs', level: 1 });
  await act(() => router.navigate({ to: '/search' }));
  await screen.findByRole('heading', { name: 'Filters' });
  expect(screen.queryByText('Dana Voss')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove sql' })).toBeNull();

  await add('skill', 'python');
  await run();
  await screen.findByText('Dana Voss');
  handlers['auth.me'] = () => ({
    user: { ...account, id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd', fullName: 'Taylor Example' },
  });
  fireEvent(window, new Event('focus'));
  expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
  await screen.findByRole('heading', { name: 'Filters' });
  expect(screen.queryByText('Dana Voss')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove python' })).toBeNull();
});

const everyStatus = () =>
  page([
    person(),
    person({ expertId: OMAR, name: 'Omar Field', poolStatus: 'paused' }),
    person({ expertId: TEST_ID, name: 'Bo Reed', poolStatus: 'blocked' }),
  ]);

it('links only to the chosen project’s staffing page, and the choice changes nothing else', async () => {
  const { user, run, choose, requests } = await open({ 'search.run': everyStatus });
  expectStaffingNote(null);
  await run();
  await screen.findByRole('option', { name: 'Later project (draft)' });
  expectStaffingNote(null);
  const results = () => screen.getByRole('link', { name: 'Dana Voss' }).closest('ul')?.outerHTML;
  const [people, before] = [results(), requests()];

  await choose('Next project');
  expectStaffingNote(PROJECT_A);
  await choose('Later project (draft)');
  expectStaffingNote(PROJECT_B);
  expect(document.body.outerHTML).not.toContain(staffingHref(PROJECT_A));
  await user.selectOptions(screen.getByLabelText('Next project'), '');
  expectStaffingNote(null);
  expect(results()).toBe(people);
  expect(requests()).toEqual(before);
});

it.each(staffingReplies)(
  'never asks about staffing, even if the reply would be %s',
  async (_why, reply) => {
    const { run, choose } = await open({
      'search.run': everyStatus,
      'matching.checkStaffing': reply,
      'staffing.check': reply,
    });
    await run();
    await choose('Next project');
    // Gives a request, and a late reply to it, time to happen.
    await act(() => new Promise((done) => setTimeout(done, 100)));
    expect(screen.getByText('Dana Voss')).toBeVisible();
    expectStaffingNote(PROJECT_A);
  },
);

it('shows the note once while paging, searching again, and with no results or an error', async () => {
  const { user, run, choose, handlers } = await open({
    'search.run': ({ cursor }) =>
      cursor === undefined
        ? page([person()], { nextCursor: 'next-1' })
        : page([person({ expertId: OMAR, name: 'Omar Field' })]),
  });
  await run();
  await choose('Next project');
  await user.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('Omar Field')).toBeVisible();
  // More results keep the chosen project.
  expectStaffingNote(PROJECT_A);

  const late = deferred<unknown>();
  handlers['search.run'] = () => late.promise;
  await run();
  expect(await screen.findByText('Searching…', { selector: 'p' })).toBeVisible();
  expectStaffingNote(null);
  await act(async () => late.resolve(page([])));
  expect(await screen.findByText('No experts match these filters')).toBeVisible();
  expectStaffingNote(null);

  handlers['search.run'] = () => new Refused('bad_request', 400);
  await run();
  expect(await screen.findByText("We couldn't finish this search")).toBeVisible();
  expectStaffingNote(null);
});

it('removes the link if the chosen project is no longer listed, or its ID isn’t valid', async () => {
  const app = await open();
  await app.run();
  await app.choose('Next project');
  expectStaffingNote(PROJECT_A);
  app.handlers['matching.listProjects'] = () => ({
    projects: [{ id: 'x/../y', name: 'Odd project', status: 'active' }],
    more: false,
  });
  await reload(app, 'search-projects');
  await screen.findByRole('option', { name: 'Odd project' });
  expect(screen.getByLabelText('Next project')).toHaveValue('');
  expectStaffingNote(null);
  await app.choose('Odd project');
  expectStaffingNote(null);
});

it('keeps no chosen project for another account', async () => {
  const { run, choose, handlers } = await open();
  await run();
  await choose('Next project');
  expectStaffingNote(PROJECT_A);
  const next = deferred<unknown>();
  handlers['search.options'] = () => next.promise;
  handlers['auth.me'] = () => ({
    user: { ...account, id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd', fullName: 'Taylor Example' },
  });
  fireEvent(window, new Event('focus'));
  expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
  // Nothing shows until the new account has loaded search itself.
  for (const text of privateText) expect(document.body.outerHTML).not.toContain(text);
  await act(async () => next.resolve(options));
  await screen.findByRole('heading', { name: 'Filters' });
  expectStaffingNote(null);
  await run();
  await screen.findByRole('option', { name: 'Next project' });
  expectStaffingNote(null);
});

it('says if projects can’t load, or if none are open', async () => {
  const { run, user, handlers } = await open({
    'matching.listProjects': () => new Refused('bad_request', 400),
  });
  await run();
  expect(await screen.findByText("We couldn't load the projects")).toBeVisible();
  expect(screen.getByText('Dana Voss')).toBeVisible();
  handlers['matching.listProjects'] = () => ({ projects: [], more: false });
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('option', { name: 'There are no open projects' })).toBeVisible();
});

it.each([
  [new Refused('wrong_role', 403), "You don't have access to this"],
  [new Refused('bad_request', 400), "We couldn't load pool search"],
])('shows a clear error if it can’t load, and nothing private (%#)', async (reply, title) => {
  openApp('/search', { 'search.options': () => reply });
  expect(await screen.findByText(title)).toBeVisible();
  expect(document.body.textContent).not.toContain(PRIVATE);
});
