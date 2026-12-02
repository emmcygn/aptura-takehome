// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createBrowserHistory, type RouterHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { account } from '../../test/network';
import ProjectsSlot from './projects.slot';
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
  matchPage,
  matchRow,
  openApp,
  ordinaryErrors,
  queryClient,
  refusals,
  reload,
  ruleId,
  rulesView,
  staffingHref,
  staffingReplies,
  startReload,
  type Handler,
} from './talent-test-support';

const open = (over: Record<string, Handler> = {}, projectId = PROJECT_A) =>
  openApp(`/matching/${projectId}`, over);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
/** The ranking's part of the page. The staffing page also has its own parts. */
const rankingIn = (path: string) =>
  path === staffingHref(PROJECT_A)
    ? screen.getByRole('region', { name: 'Candidate ranking' })
    : document.body;
/** Gives replies that have already been sent time to reach the page. */
const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));
function expectNoRulesInUse() {
  expect(screen.queryByRole('region', { name: 'Rules in use' })).toBeNull();
  expect(document.body.textContent).not.toMatch(
    /Rules in use|Minimum hours available for ranking each week:|Skills: |Saved for this project|No rules are saved|weren't used|couldn't load this project's rules/,
  );
  expect(screen.queryByRole('button', { name: 'Load the rules' })).toBeNull();
}

describe('the ranking', () => {
  it('shows the rules from each ranking even while the editor has different rules', async () => {
    const second = deferred<unknown>();
    const user = userEvent.setup();
    const snapshot = (value: number) =>
      rulesView({ items: [{ id: ruleId(8), kind: 'min_weekly_hours', value }] });
    open({
      'matching.getRules': () => snapshot(50),
      'matching.list': ({ group }) =>
        group === 'ranked' ? matchPage({ rules: snapshot(12) }) : second.promise,
    });
    expect(
      await screen.findByText('Minimum hours available for ranking each week: 12'),
    ).toBeVisible();
    expect(screen.queryByText('Minimum hours available for ranking each week: 50')).toBeNull();
    await user.click(screen.getByRole('tab', { name: /Needs checking/ }));
    await act(async () => second.resolve(matchPage({ rules: snapshot(24) })));
    expect(
      await screen.findByText('Minimum hours available for ranking each week: 24'),
    ).toBeVisible();
  });
  it('shows who is ranked, why, and the rules in use, and says it decides nothing', async () => {
    const { sent } = open();
    const row = within(
      (await screen.findByRole('link', { name: 'Dana Voss' })).closest('li') as HTMLElement,
    );
    expect(screen.getByRole('heading', { name: 'Matches', level: 1 })).toBeVisible();
    expect(
      screen.getByRole('heading', { name: 'Matches: Financial model evaluation' }),
    ).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Ranked 18' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/^As of 1 Dec 2026/)).toBeVisible();
    expect(sent('matching.list')).toEqual([
      { projectId: PROJECT_A, group: 'ranked', includePipeline: false, limit: 20 },
    ]);
    expect(row.getByRole('img', { name: 'Position 1' })).toBeVisible();
    expect(row.getByRole('link', { name: 'Dana Voss' })).toHaveAttribute(
      'href',
      `/profiles/experts/${DANA}`,
    );
    const parts = row.getByRole('list', { name: 'Score parts' });
    expect(parts).toHaveTextContent('Skills 26.7/44.4');
    expect(parts).toHaveTextContent('Fields 22.2/22.2');
    // Nothing in this project uses it.
    expect(parts).not.toHaveTextContent('Experience');

    const why = row.getByRole('button', { name: 'Why? for Dana Voss' });
    expect(why).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('No matching skill')).not.toBeVisible();
    why.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(why).toHaveAttribute('aria-expanded', 'true');
    expect(row.getByText('Valuation. Added by the expert, not checked by Aptura')).toBeVisible();
    expect(row.getByText('No matching skill')).toBeVisible();
    expect(row.getByText('The points above add up to the score.')).toBeVisible();

    const rules = within(await screen.findByRole('region', { name: 'Rules in use' }));
    expect(rules.getByText('Saved for this project.')).toBeVisible();
    expect(
      rules.getByText('Skills: financial modelling (required), excel (preferred)'),
    ).toBeVisible();
    expect(rules.getByText('Fields: finance (required)')).toBeVisible();
    expect(rules.getByText('Minimum hours available for ranking each week: 10')).toBeVisible();
    expect(rules.queryByText(/weren't used/)).toBeNull();

    expect(row.getByText('12 hours available for ranking each week')).toBeVisible();
    expect(screen.getByText(/a person should confirm that tier first/)).toBeVisible();
    expect(screen.getByText(/It doesn't use CVs/)).toBeVisible();
    expect(
      screen.getByText(/hours available for ranking, but other work might not be included\./),
    ).toBeVisible();
    expect(document.body.textContent).not.toMatch(
      /\b(hire|hired|reject|rejected|winner|domains?|credentials?)\b/i,
    );
  });

  // Nothing here may say whether someone can be staffed, used or assigned.
  const STAFFING_CLAIM =
    /not available for this project|\bfree hours|hours a week are free|open to new projects|finished onboarding|onboarding not|\b(can|can't|can’t|cannot|can never) be (staffed|used|assigned)/i;

  it.each([
    [
      'low hours',
      'hours',
      '8 hours available for ranking each week. This project needs at least 10.',
    ],
    ['no hours', 'hours', 'No hours available for ranking.'],
    ['an inactive account', 'account', 'The account isn’t active.'],
    ['pool status', 'pool', "Pool status isn't active"],
    ['a current assignment', 'already_assigned', 'Already on this project.'],
  ] as const)('groups %s under a ranking check that isn’t met', async (_why, key, label) => {
    const user = userEvent.setup();
    const counts = { ranked: 0, needs_checking: 0, excluded: 1 };
    open({
      'matching.list': ({ group }) =>
        matchPage({
          counts,
          rows: group === 'excluded' ? [matchRow({ checks: [{ key, state: 'fail', label }] })] : [],
        }),
    });
    expect(await screen.findByText(/1 person under Doesn't meet a ranking check\./)).toBeVisible();
    expect(document.body.textContent).not.toMatch(STAFFING_CLAIM);
    await user.click(button("See Doesn't meet a ranking check (1)"));
    const heading = await screen.findByRole('heading', { name: /^Doesn't meet a ranking check/ });
    expect(heading).toBeVisible();
    expect(heading.textContent).toBe("Doesn't meet a ranking check · showing 1 to 1 of 1");
    expect(screen.getByRole('tab', { name: /^Doesn't meet a ranking check/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('list', { name: 'Checks to look at' }).textContent).toBe(
      `Not met${label}`,
    );
    expect(document.body.textContent).not.toMatch(STAFFING_CLAIM);
  });

  // `ranking.db.test.ts` checks that the real API sends these exact labels.
  it.each([
    ['account', 'pass', 'The account is active.'],
    ['account', 'fail', 'The account isn’t active.'],
    ['pool', 'pass', 'Pool status is active'],
    ['pool', 'fail', "Pool status isn't active"],
    ['already_assigned', 'pass', 'Not already on this project.'],
    ['already_assigned', 'fail', 'Already on this project.'],
    ['hours', 'pass', '20 hours available for ranking each week.'],
    ['hours', 'pass', 'Hours available for ranking aren’t known, and this project has no minimum.'],
    [
      'hours',
      'unknown',
      'Hours available for ranking aren’t known. This project needs at least 5 a week. Ask the expert to update their hours, or change the rule.',
    ],
    [
      'hours',
      'fail',
      'There aren’t enough hours available for ranking. This project needs at least 21 a week.',
    ],
    ['hours', 'fail', '20 hours available for ranking each week. This project needs at least 21.'],
    ['hours', 'fail', 'No hours available for ranking.'],
  ] as const)('shows the %s check (%s) as “%s”', async (key, state, label) => {
    open({
      'matching.list': () => matchPage({ rows: [matchRow({ checks: [{ key, state, label }] })] }),
    });
    await screen.findByText('Dana Voss');
    fireEvent.click(button('Why? for Dana Voss'));
    const checks = screen.getByRole('region', { name: 'Checks for Dana Voss' });
    const word = { pass: 'Met', fail: 'Not met', unknown: 'Needs checking' }[state];
    expect(within(checks).getByText(label)).toBeVisible();
    expect(within(checks).getByRole('listitem').textContent).toBe(`${word}${label}`);
    expect(document.body.textContent).not.toMatch(STAFFING_CLAIM);
  });

  it('uses the same words for the hours rule in the ranking and the editor', async () => {
    open();
    expect(
      await screen.findByText('Minimum hours available for ranking each week: 10'),
    ).toBeVisible();
    fireEvent.click(button('Edit rules'));
    expect(
      await screen.findByLabelText(/^Minimum hours available for ranking each week/),
    ).toHaveValue('10');
    expect(
      screen.getByText(
        "People with fewer hours available for ranking don't meet this rule. Other work might not be included. People whose hours aren't known need checking.",
      ),
    ).toBeVisible();
    expect(screen.getByText(/The minimum hours available for ranking can\./)).toBeVisible();
    expect(document.body.textContent).not.toMatch(/free hours/i);
  });

  it('shows unknown hours, checks and missing applications, and if points don’t add up', async () => {
    open({
      'matching.list': () =>
        matchPage({
          rows: [
            matchRow({
              score: 80,
              freeHours: null,
              onboarded: false,
              checks: [
                {
                  key: 'hours',
                  state: 'unknown',
                  label:
                    'Hours available for ranking aren’t known. This project needs at least 10 a week. Ask the expert to update their hours, or change the rule.',
                },
                { key: 'already_assigned', state: 'fail', label: 'Already on this project.' },
              ],
            }),
          ],
        }),
    });
    expect(await screen.findByText('Hours available for ranking not known')).toBeVisible();
    expect(screen.getByText('No ready or staffed application')).toBeVisible();
    expect(document.body.textContent).not.toMatch(STAFFING_CLAIM);
    const checks = screen.getByRole('list', { name: 'Checks to look at' });
    expect(checks).toHaveTextContent('Needs checkingHours available for ranking aren’t known.');
    expect(checks).toHaveTextContent('Not metAlready on this project.');
    fireEvent.click(button(/^Why\?/));
    expect(screen.getByText(/don't add up to the score/)).toBeVisible();
  });

  it('says how many project tags weren’t used, without showing them', async () => {
    open({
      'matching.list': () =>
        matchPage({ rules: rulesView({ source: 'project', revision: 0, ignored: 2 }) }),
    });
    expect(await screen.findByText(/Some of this project's tags weren't used \(2\)/)).toBeVisible();
    expect(screen.getByText(/come from the project's own skills and fields/)).toBeVisible();
  });

  it('says nothing about rules or tags if neither the ranking nor the rules load', async () => {
    const { sent } = open({
      'matching.list': () => new Refused('no_usable_rules', 412),
      'matching.getRules': () => new Refused('bad_request', 400),
    });
    expect(await screen.findByText('This project has no usable rules')).toBeVisible();
    await waitFor(() => expect(sent('matching.getRules')).toHaveLength(1));
    await settle();
    expectNoRulesInUse();
  });

  it('ranks nobody without usable rules, and lets ops add some', async () => {
    open({
      'matching.list': () => new Refused('no_usable_rules', 412),
      'matching.getRules': () =>
        rulesView({ source: 'project', revision: 0, ignored: 3, items: [] }),
    });
    expect(await screen.findByText('This project has no usable rules')).toBeVisible();
    await settle();
    expectNoRulesInUse();
    expect(screen.queryByRole('link', { name: 'Dana Voss' })).toBeNull();
    expect(screen.queryByText('No one is ranked yet')).toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE);
    fireEvent.click(button('Add rules'));
    expect(await screen.findByRole('region', { name: 'Skills' })).toBeVisible();
    // The editor still says that some of the project's tags weren't used.
    expect(screen.getByText(/Some aren't on our list, so they weren't used/)).toBeVisible();
  });

  it('never offers to fix a saved rule that can’t be used', async () => {
    const refuse = () => new Refused('unsupported_rule');
    open({ 'matching.list': refuse, 'matching.getRules': refuse });
    expect(await screen.findByText("This project's rules can't be used")).toBeVisible();
    expect(screen.getByText(/You can't fix this here/)).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit rules' })).toBeNull());
    expect(screen.queryByRole('button', { name: /try again|load the rules/i })).toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE);
  });

  it('asks for the other groups, and for people without a ready or staffed application', async () => {
    const user = userEvent.setup();
    const { sent } = open({
      'matching.list': ({ group, includePipeline }) =>
        matchPage({
          rows: [matchRow({ name: `${String(group)} ${includePipeline ? 'with' : 'without'}` })],
        }),
    });
    expect(await screen.findByText('ranked without')).toBeVisible();
    await user.click(screen.getByRole('tab', { name: /Needs checking/ }));
    expect(await screen.findByText('needs_checking without')).toBeVisible();
    await user.click(screen.getByRole('tab', { name: /^Doesn't meet a ranking check/ }));
    expect(await screen.findByText('excluded without')).toBeVisible();
    await user.click(
      screen.getByRole('checkbox', {
        name: 'Include people without a ready or staffed application',
      }),
    );
    expect(await screen.findByText('excluded with')).toBeVisible();
    expect(sent('matching.list')).toHaveLength(4);
  });

  it('moves between pages, then starts again from page 1 if the results change', async () => {
    const { sent, handlers } = open({
      'matching.list': ({ cursor }) =>
        cursor === 'next-1'
          ? matchPage({
              rows: [matchRow({ name: 'Second Page', position: 2 })],
              rules: rulesView({ items: [{ id: ruleId(4), kind: 'min_weekly_hours', value: 20 }] }),
              nextCursor: 'next-2',
            })
          : cursor === 'next-2'
            ? new Refused('results_changed')
            : matchPage({ nextCursor: 'next-1' }),
    });
    await screen.findByText('Dana Voss');
    expect(button('Previous page')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button('Next page'));
    expect(await screen.findByText('Second Page')).toBeVisible();
    // The rules come from the same reply as the people.
    expect(screen.getByText('Minimum hours available for ranking each week: 20')).toBeVisible();
    expect(screen.queryByText('Minimum hours available for ranking each week: 10')).toBeNull();
    await waitFor(() => expect(screen.getByRole('heading', { name: /^Matches: / })).toHaveFocus());
    fireEvent.click(button('Next page'));
    expect(await screen.findByText('The results changed')).toBeVisible();
    // Nobody from the old results stays on the page.
    expect(screen.queryByText('Second Page')).toBeNull();

    handlers['matching.list'] = () => matchPage({ rows: [matchRow({ name: 'Fresh Person' })] });
    fireEvent.click(
      within(screen.getByText('The results changed').closest('div') as HTMLElement).getByRole(
        'button',
        { name: 'Refresh' },
      ),
    );
    expect(await screen.findByText('Fresh Person')).toBeVisible();
    expect(screen.getByText('Page 1')).toBeVisible();
    expect(sent('matching.list').map(({ cursor }) => cursor)).toEqual([
      undefined,
      'next-1',
      'next-2',
      undefined,
    ]);
  });

  it('explains an empty ranking, and points to the other groups', async () => {
    open({
      'matching.list': ({ group }) =>
        matchPage({
          rows: group === 'ranked' ? [] : [matchRow({ name: 'Someone To Check' })],
          counts: { ranked: 0, needs_checking: 1, excluded: 0 },
        }),
    });
    expect(await screen.findByText('No one is ranked yet')).toBeVisible();
    expect(screen.getByText(/1 person under Needs checking/)).toBeVisible();
    expect(
      screen.getByText(/People without a ready or staffed application aren't included unless/),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: "Open the project's staffing page" })).toHaveAttribute(
      'href',
      `/projects/${PROJECT_A}/staffing`,
    );
    fireEvent.click(button('See Needs checking (1)'));
    expect(await screen.findByText('Someone To Check')).toBeVisible();
  });

  it.each([
    [new Refused('wrong_role', 403), "You don't have access to this"],
    [new Refused('project_not_found', 404), "We couldn't find this ranking"],
    [new Refused('bad_request', 400), "We couldn't load this ranking"],
  ])('shows a clear error, and nothing private (%#)', async (reply, title) => {
    open({ 'matching.list': () => reply });
    expect(await screen.findByText(title)).toBeVisible();
    expect(document.body.textContent).not.toContain(PRIVATE);
  });

  it('asks for nothing if the project ID isn’t valid', async () => {
    const { sent } = open({}, 'not-an-id');
    expect(await screen.findByText("We couldn't find this project")).toBeVisible();
    expect([...sent('matching.list'), ...sent('matching.getRules')]).toEqual([]);
  });

  it('shows the ranking on the staffing page, without linking that page to itself', async () => {
    openApp(`/projects/${PROJECT_A}/staffing`, {
      'matching.list': () =>
        matchPage({ rows: [], counts: { ranked: 0, needs_checking: 0, excluded: 0 } }),
    });
    const region = within(await screen.findByRole('region', { name: 'Candidate ranking' }));
    expect(await region.findByText('No one is ranked yet')).toBeVisible();
    expect(region.getByText("You're on the project's staffing page.")).toBeVisible();
    expect(region.queryByRole('link', { name: /staffing page/ })).toBeNull();
  });

  it('lists open projects on the main Projects page, so ops can reach their rankings', async () => {
    const { router, sent } = openApp('/projects', {
      'matching.listProjects': () => ({
        projects: [
          { id: PROJECT_A, name: 'Financial model evaluation', status: 'active' },
          { id: PROJECT_B, name: 'Contract annotation', status: 'draft' },
        ],
        more: true,
      }),
    });
    const list = within(await screen.findByRole('region', { name: 'Ranked experts by project' }));
    const link = await list.findByRole('link', { name: 'Financial model evaluation' });
    expect(link.closest('li')).toHaveTextContent('Active');
    expect(list.getByRole('link', { name: 'Contract annotation' }).closest('li')).toHaveTextContent(
      'Draft',
    );
    expect(list.getByText('Only the 50 newest open projects are shown.')).toBeVisible();
    expect(
      list.getByRole('link', { name: 'Staffing for Financial model evaluation' }),
    ).toHaveAttribute('href', `/projects/${PROJECT_A}/staffing`);
    // Only active projects can be staffed.
    expect(list.queryByRole('link', { name: 'Staffing for Contract annotation' })).toBeNull();
    expect(screen.queryByText('There are no projects to show yet.')).toBeNull();
    await userEvent.setup().click(link);
    expect(await screen.findByText('Dana Voss')).toBeVisible();
    expect(router.state.location.pathname).toBe(`/matching/${PROJECT_A}`);
    expect(sent('matching.list')).toHaveLength(1);
  });

  it('says if there are no open projects, or if they can’t load', async () => {
    const { handlers } = openApp('/projects', {
      'matching.listProjects': () => new Refused('bad_request', 400),
    });
    expect(await screen.findByText("We couldn't load these projects")).toBeVisible();
    expect(document.body.textContent).not.toContain(PRIVATE);
    handlers['matching.listProjects'] = () => ({ projects: [], more: false });
    fireEvent.click(button('Try again'));
    expect(await screen.findByText(/There are no open projects/)).toBeVisible();
  });

  it('links to one project’s ranking, and to nothing if its ID isn’t valid', () => {
    const one = render(<ProjectsSlot params={{ projectId: PROJECT_A }} />);
    expect(screen.getByRole('link', { name: /ranked experts/ })).toHaveAttribute(
      'href',
      `/matching/${PROJECT_A}`,
    );
    one.unmount();
    for (const projectId of ['', 'x/../y']) {
      const none = render(<ProjectsSlot params={{ projectId }} />);
      expect(none.container).toBeEmptyDOMElement();
      none.unmount();
    }
  });
});

describe('the rules in use after an error', () => {
  const OLD = 'Minimum hours available for ranking each week: 10';
  const NEW = 'Minimum hours available for ranking each week: 24';
  const newRules = () =>
    rulesView({ revision: 9, items: [{ id: ruleId(8), kind: 'min_weekly_hours', value: 24 }] });
  const ruleErrors: [string, Handler, string][] = [
    [
      'no_usable_rules',
      () => new Refused('no_usable_rules', 412),
      'This project has no usable rules',
    ],
    ['results_changed', () => new Refused('results_changed'), 'The results changed'],
    [
      'unsupported_rule',
      () => new Refused('unsupported_rule'),
      "This project's rules can't be used",
    ],
  ];
  const errors: typeof ruleErrors = [
    ...ruleErrors,
    ...ordinaryErrors.map(([why, reply]): [string, Handler, string] => [
      why,
      reply,
      "We couldn't load this ranking",
    ]),
    ['a 404', () => new Refused('not_found', 404), "We couldn't find this ranking"],
  ];
  // The results_changed message has its own Refresh button, after this one.
  const refresh = () => screen.getAllByRole('button', { name: 'Refresh' })[0] as HTMLElement;
  const moves: [string, () => HTMLElement][] = [
    ['changing group', () => screen.getByRole('tab', { name: /Needs checking/ })],
    ['changing page', () => button('Next page')],
    ['refreshing', refresh],
  ];
  // Some errors are tried once more first.
  const findTitle = (title: string) => screen.findByText(title, undefined, { timeout: 3000 });

  it.each(
    moves.flatMap(([how, control]) => errors.map((error) => [how, ...error, control] as const)),
  )(
    'after %s gets %s, shows no rules until a retry works, then only the new ones',
    async (_how, _why, reply, title, control) => {
      const user = userEvent.setup();
      const { handlers, sent } = open({
        'matching.list': () => matchPage({ nextCursor: 'next-1' }),
      });
      expect(await screen.findByText(OLD)).toBeVisible();
      // `getRules` keeps sending the old rules.
      handlers['matching.list'] = reply;
      await user.click(control());
      expect(await findTitle(title)).toBeVisible();
      await settle();
      expectNoRulesInUse();

      const retry = deferred<unknown>();
      handlers['matching.list'] = () => retry.promise;
      const before = sent('matching.list').length;
      await user.click(screen.queryByRole('button', { name: 'Try again' }) ?? refresh());
      await waitFor(() => expect(sent('matching.list')).toHaveLength(before + 1));
      await settle();
      expectNoRulesInUse();
      await act(async () => retry.resolve(matchPage({ rules: newRules() })));
      expect(await screen.findByText(NEW)).toBeVisible();
      expect(screen.queryByText(OLD)).toBeNull();
    },
  );

  it.each(
    ['slow', 'failed'].flatMap((rules) => ruleErrors.map((error) => [rules, ...error] as const)),
  )(
    'with %s rules, shows none after %s, and the editor still works',
    async (rules, why, reply, title) => {
      const user = userEvent.setup();
      const late = deferred<unknown>();
      const { handlers, sent } = open();
      expect(await screen.findByText(OLD)).toBeVisible();
      handlers['matching.getRules'] = () =>
        rules === 'slow' ? late.promise : new Refused('bad_request', 400);
      handlers['matching.list'] = reply;
      await user.click(refresh());
      expect(await findTitle(title)).toBeVisible();
      await waitFor(() => expect(sent('matching.getRules')).toHaveLength(2));
      await settle();
      expectNoRulesInUse();
      // A late reply with the old rules changes nothing.
      await act(async () => late.resolve(rulesView()));
      await settle();
      expectNoRulesInUse();

      if (why === 'unsupported_rule') {
        expect(screen.queryByRole('button', { name: 'Edit rules' })).toBeNull();
        return;
      }
      handlers['matching.getRules'] = newRules;
      await user.click(button('Edit rules'));
      expect(
        await screen.findByLabelText(/Minimum hours available for ranking each week/),
      ).toHaveValue('24');
    },
  );

  it.each(ruleErrors)(
    'never shows the last project’s or account’s rules after %s',
    async (_why, reply, title) => {
      const { router, handlers } = open();
      expect(await screen.findByText(OLD)).toBeVisible();
      handlers['matching.list'] = reply;
      await act(() => router.navigate({ to: `/matching/${PROJECT_B}` }));
      expect(await findTitle(title)).toBeVisible();
      await settle();
      expectNoRulesInUse();

      handlers['matching.list'] = () => matchPage();
      await act(() => router.navigate({ to: `/matching/${PROJECT_A}` }));
      expect(await screen.findByText(OLD)).toBeVisible();
      handlers['matching.list'] = reply;
      handlers['auth.me'] = () => ({
        user: {
          ...account,
          id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd',
          fullName: 'Taylor Example',
        },
      });
      fireEvent(window, new Event('focus'));
      expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
      expect(await findTitle(title)).toBeVisible();
      await settle();
      expectNoRulesInUse();
    },
  );
});

describe('what’s kept', () => {
  it('ignores a late reply for an earlier project', async () => {
    const late = deferred<unknown>();
    const { router, sent } = open({
      'matching.list': ({ projectId }) =>
        projectId === PROJECT_A
          ? late.promise
          : matchPage({
              project: { id: PROJECT_B, name: 'Project B' },
              rows: [matchRow({ name: 'Person For B', expertId: OMAR })],
            }),
    });
    await waitFor(() => expect(sent('matching.list')).toHaveLength(1));
    await act(() => router.navigate({ to: `/matching/${PROJECT_B}` }));
    expect(await screen.findByText('Person For B')).toBeVisible();
    await act(async () => late.resolve(matchPage()));
    expect(screen.queryByText('Dana Voss')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Matches: Project B' })).toBeVisible();
  });

  it('never shows old results when someone comes back', async () => {
    const { router, handlers, sent } = open();
    await screen.findByText('Dana Voss');
    await act(() => router.navigate({ to: '/jobs' }));
    await screen.findByRole('heading', { name: 'Jobs', level: 1 });
    const next = deferred<unknown>();
    handlers['matching.list'] = () => next.promise;
    await act(() => router.navigate({ to: `/matching/${PROJECT_A}` }));
    await waitFor(() => expect(sent('matching.list')).toHaveLength(2));
    expect(screen.queryByText('Dana Voss')).toBeNull();
    await act(async () => next.resolve(matchPage({ rows: [matchRow({ name: 'New Person' })] })));
    expect(await screen.findByText('New Person')).toBeVisible();
  });

  it('clears everything when a different account takes over', async () => {
    const { handlers } = open();
    await screen.findByText('Dana Voss');
    handlers['auth.me'] = () => ({
      user: { ...account, id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd', fullName: 'Taylor Example' },
    });
    const next = deferred<unknown>();
    handlers['matching.list'] = () => next.promise;
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
    expect(screen.queryByText('Dana Voss')).toBeNull();
  });
});

describe('editing the rules', () => {
  // A browser question freezes the page, so private details could stay on show.
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
  });
  afterEach(() => {
    expect(window.confirm).not.toHaveBeenCalled();
  });
  const otherAccount = {
    ...account,
    id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd',
    fullName: 'Taylor Example',
  };
  /** Whether closing or reloading the tab would make the browser ask first. It never should. */
  const unload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    // Browsers also ask if this is set, even if the event isn't prevented.
    const setReturnValue = vi.fn();
    Object.defineProperty(event, 'returnValue', { set: setReturnValue });
    window.dispatchEvent(event);
    return event.defaultPrevented || setReturnValue.mock.calls.length > 0;
  };

  async function edit(over: Record<string, Handler> = {}, history?: RouterHistory) {
    const user = userEvent.setup();
    const app = openApp(`/matching/${PROJECT_A}`, over, history);
    await screen.findByRole('region', { name: 'Rules in use' });
    await user.click(button('Edit rules'));
    await screen.findByRole('region', { name: 'Skills' });
    const add = async (tag: string, word: 'skill' | 'field' = 'skill') => {
      const input = screen.getByLabelText(`Add a ${word}`);
      await user.clear(input);
      await user.type(input, `${tag}{Enter}`);
    };
    return { ...app, user, add };
  }

  it.each([true, false])(
    'reports the outcome of a delayed ranking refresh (success %s)',
    async (success) => {
      const { user, add, handlers, sent } = await edit();
      const saving = deferred<unknown>();
      const refresh = deferred<unknown>();
      await add('valuation');
      handlers['matching.saveRules'] = () => saving.promise;
      handlers['matching.list'] = () => refresh.promise;
      await user.click(button('Save rules'));
      await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
      expect(button('Cancel')).toBeDisabled();
      expect(sent('matching.list')).toHaveLength(1);
      await act(async () => saving.resolve({ revision: 6 }));
      await waitFor(() => expect(sent('matching.list')).toHaveLength(2));
      expect(await screen.findByText('Rules saved. Refreshing the list…')).toBeVisible();
      expect(screen.queryByText(/are up to date/)).toBeNull();
      await act(async () =>
        refresh.resolve(success ? matchPage() : new Refused('bad_request', 400)),
      );
      expect(
        await screen.findByText(success ? /are up to date/ : /the list couldn't be refreshed/),
      ).toBeVisible();
    },
  );

  it.each(['skill', 'field'] as const)(
    'prevents saving typed %s text, and only the dialog asks about it',
    async (word) => {
      window.history.replaceState(null, '', `/matching/${PROJECT_A}`);
      const history = createBrowserHistory();
      onTestFinished(() => {
        history.destroy();
        window.history.replaceState(null, '', '/');
      });
      const { user, sent } = await edit({}, history);
      const input = screen.getByLabelText(`Add a ${word}`);
      // If it can't be added, the text stays and still counts as a change.
      await user.type(input, 'made-up{Enter}');
      expect(await screen.findByText(`Choose a ${word} from the list.`)).toBeVisible();
      expect(input).toHaveValue('made-up');
      expect(unload()).toBe(false);
      await user.click(button('Cancel'));
      expect(await screen.findByText('Close without saving?')).toBeVisible();
      await user.click(button('Keep editing'));
      await user.clear(input);
      expect(unload()).toBe(false);
      await user.type(input, word === 'skill' ? 'valuation' : 'banking');
      await user.click(button('Save rules'));
      expect(await screen.findByText(`Add this ${word}, or clear the box.`)).toBeVisible();
      expect(input).toHaveFocus();
      expect(sent('matching.saveRules')).toEqual([]);
      await user.keyboard('{Escape}');
      expect(await screen.findByText('Close without saving?')).toBeVisible();
      await user.click(button('Keep editing'));
      await user.click(button('Cancel'));
      expect(screen.getByText('Close without saving?')).toBeVisible();
      await user.click(button('Keep editing'));
      await user.clear(input);
      await user.type(input, '   ');
      expect(unload()).toBe(false);
      await user.click(button('Cancel'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it('keeps warning about a typed field when other edits exist, then saves it after Add', async () => {
    const { user, add, sent } = await edit();
    await add('valuation');
    const field = screen.getByLabelText('Add a field');
    await user.type(field, 'banking');
    await user.click(button('Save rules'));
    expect(await screen.findByText('Add this field, or clear the box.')).toBeVisible();
    expect(sent('matching.saveRules')).toEqual([]);
    expect(unload()).toBe(false);
    await user.click(button('Cancel'));
    expect(screen.getByText('Close without saving?')).toBeVisible();
    await user.click(button('Keep editing'));
    expect(field).toHaveValue('banking');
    await user.click(button('Add field'));
    expect(field).toHaveValue('');
    await user.click(button('Save rules'));
    await screen.findByText(/are up to date/);
    expect(sent('matching.saveRules')).toEqual([
      expect.objectContaining({
        items: expect.arrayContaining([
          expect.objectContaining({ kind: 'domain', tag: 'banking' }),
        ]),
      }),
    ]);
  });

  it('locks editing and closing while a refusal is pending, then keeps the edits', async () => {
    const reply = deferred<unknown>();
    const { user, add, sent } = await edit({ 'matching.saveRules': () => reply.promise });
    await add('valuation');
    await user.click(button('Cancel'));
    // All in the same moment, before the page can show that it's saving.
    const queued = [
      'Discard changes',
      'Cancel',
      'Close',
      'Remove valuation',
      'Remove excel',
      'Save rules',
    ].map(button);
    act(() => {
      button('Save rules').click();
      for (const element of queued) element.click();
    });
    await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByLabelText('How much excel matters')).toBeVisible();
    expect(screen.queryByText('Close without saving?')).toBeNull();
    await user.click(button('Cancel'));
    await user.click(button('Close'));
    await user.keyboard('{Escape}');
    expect(screen.queryByText('Close without saving?')).toBeNull();
    expect(button('Close')).toHaveAttribute('aria-disabled', 'true');
    expect(button('Add skill')).toBeDisabled();
    expect(button('Add field')).toBeDisabled();
    expect(button('Remove valuation')).toBeDisabled();
    await user.click(button('Add skill'));
    await user.click(button('Remove valuation'));
    const importance = screen.getByLabelText('How much valuation matters');
    await user.selectOptions(importance, 'preferred');
    expect(importance).toHaveValue('required');
    const hours = screen.getByLabelText(/Minimum hours available for ranking/);
    expect(hours).toBeDisabled();
    await expect(user.clear(hours)).rejects.toThrow(/only supported on editable elements/);
    expect(hours).toHaveValue('10');
    await act(async () => reply.resolve(new Refused('unknown_term', 400)));
    expect(await screen.findByText(/One of the rules can't be used/)).toBeVisible();
    expect(importance).toBeEnabled();
    expect(importance).toHaveValue('required');
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
  });

  it('never stops the tab closing during a save, and ignores a late reply after leaving', async () => {
    const reply = deferred<unknown>();
    window.history.replaceState(null, '', `/matching/${PROJECT_A}`);
    const history = createBrowserHistory();
    onTestFinished(() => {
      history.destroy();
      window.history.replaceState(null, '', '/');
    });
    const { user, add, router, sent } = await edit(
      {
        'matching.saveRules': () => reply.promise,
        'matching.list': ({ projectId }) =>
          projectId === PROJECT_A
            ? matchPage()
            : matchPage({
                project: { id: PROJECT_B, name: 'Second project' },
                rules: rulesView({ projectId: PROJECT_B }),
              }),
      },
      history,
    );
    await add('valuation');
    await user.click(button('Save rules'));
    await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
    expect(unload()).toBe(false);
    await act(async () => {
      void router.navigate({ to: '/matching/$projectId', params: { projectId: PROJECT_B } });
    });
    await screen.findByRole('heading', { name: 'Matches: Second project' });
    expect(unload()).toBe(false);
    await act(async () => reply.resolve({ revision: 6 }));
    expect(screen.queryByText(/^Rules saved/)).toBeNull();
    expect(sent('matching.list').map(({ projectId }) => projectId)).toEqual([PROJECT_A, PROJECT_B]);
  });

  /** Real browser history: Project B, Jobs, Project A with its editor open, Projects, Jobs. */
  async function editInHistory(over: Record<string, Handler> = {}) {
    window.history.pushState(null, '', `/matching/${PROJECT_B}`);
    const history = createBrowserHistory();
    onTestFinished(() => {
      history.destroy();
      window.history.replaceState(null, '', '/');
    });
    const user = userEvent.setup();
    const app = openApp(
      '/',
      {
        'matching.list': ({ projectId }) =>
          projectId === PROJECT_A
            ? matchPage()
            : matchPage({
                project: { id: PROJECT_B, name: 'Second project' },
                rules: rulesView({ projectId: PROJECT_B }),
                rows: [matchRow({ name: 'Person For B', expertId: OMAR })],
              }),
        ...over,
      },
      history,
    );
    await screen.findByText('Person For B');
    for (const to of ['/jobs', `/matching/${PROJECT_A}`, '/projects', '/jobs']) {
      await act(() => app.router.navigate({ to }));
    }
    /** Moves as the browser's own buttons do, and checks the address and page agree. */
    const move = async (delta: number, path: string) => {
      act(() => window.history.go(delta));
      await waitFor(() => {
        expect(window.location.pathname).toBe(path);
        expect(app.router.state.location.pathname).toBe(path);
      });
      expect(window.history.state).toEqual(app.router.state.location.state);
    };
    await move(-2, `/matching/${PROJECT_A}`);
    await screen.findByText('Dana Voss');
    await user.click(button('Edit rules'));
    const input = await screen.findByLabelText('Add a skill');
    // The page behind can't be used, and nothing in the dialog leads anywhere else.
    expect(screen.queryAllByRole('link')).toEqual([]);
    await user.type(input, 'valuation');
    return { ...app, user, move };
  }

  it.each(
    [
      ['Back', -1, '/jobs'] as const,
      ['Forward', 1, '/projects'] as const,
      ['a jump back', -2, `/matching/${PROJECT_B}`] as const,
      ['a jump forward', 2, '/jobs'] as const,
    ].flatMap((move) =>
      ['typed text', 'an edit', 'a save running'].map((state) => [...move, state] as const),
    ),
  )('never stops %s (%s, to %s) with %s', async (_name, delta, path, state) => {
    const reply = deferred<unknown>();
    const app = await editInHistory({ 'matching.saveRules': () => reply.promise });
    if (state !== 'typed text') await app.user.keyboard('{Enter}');
    if (state === 'a save running') {
      await app.user.click(button('Save rules'));
      await waitFor(() => expect(app.sent('matching.saveRules')).toHaveLength(1));
    }
    expect(unload()).toBe(false);
    await app.move(delta, path);
    const heading = {
      '/jobs': 'Jobs',
      '/projects': 'Projects',
      [`/matching/${PROJECT_B}`]: 'Matches: Second project',
    }[path];
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.outerHTML).not.toContain('valuation');
    expect(unload()).toBe(false);
    await act(async () => reply.resolve({ revision: 6 }));
    expect(window.location.pathname).toBe(path);
    expect(document.body).not.toHaveTextContent(/rules saved/i);
  });

  it.each<[string, unknown]>([
    ['a success', { revision: 6 }],
    ['an error', new Refused('internal_error', 500)],
    ['a stale save', new Refused('stale_revision')],
    ...refusals.map((reply): [string, unknown] => [`${reply.status} ${reply.reason}`, reply]),
  ])('is safe when a save gets %s after going back to another project', async (_name, reply) => {
    const save = deferred<unknown>();
    const app = await editInHistory({ 'matching.saveRules': () => save.promise });
    await app.user.keyboard('{Enter}');
    await app.user.click(button('Save rules'));
    await waitFor(() => expect(app.sent('matching.saveRules')).toHaveLength(1));
    await app.move(-2, `/matching/${PROJECT_B}`);
    await screen.findByText('Person For B');
    const lists = app.sent('matching.list');
    await act(async () => save.resolve(reply));
    if (reply instanceof Refused && [401, 403].includes(reply.status)) {
      await expectNoAccess(app, ['Person For B', 'Second project', 'valuation']);
    } else {
      expect(screen.getByText('Person For B')).toBeVisible();
      expect(screen.queryByText("You don't have access to this")).toBeNull();
    }
    expect(app.sent('matching.list')).toEqual(lists);
    expect(app.sent('matching.saveRules')).toHaveLength(1);
    expect(document.body).not.toHaveTextContent(/rules saved|nothing was saved/i);
    expect(window.location.pathname).toBe(`/matching/${PROJECT_B}`);
  });

  it('ignores an old account’s save after going back and changing account', async () => {
    const save = deferred<unknown>();
    const app = await editInHistory({ 'matching.saveRules': () => save.promise });
    await app.user.keyboard('{Enter}');
    await app.user.click(button('Save rules'));
    await waitFor(() => expect(app.sent('matching.saveRules')).toHaveLength(1));
    await app.move(-2, `/matching/${PROJECT_B}`);
    app.handlers['auth.me'] = () => ({ user: otherAccount });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
    expect(await screen.findByText('Person For B')).toBeVisible();
    const before = app.requests();
    await act(async () => save.resolve(new Refused('wrong_role', 403)));
    expect(screen.getByText('Person For B')).toBeVisible();
    expect(app.requests()).toEqual(before);
  });

  it('goes to sign-in without asking when a request says they’re signed out', async () => {
    const app = await editInHistory();
    await app.user.keyboard('{Enter}');
    app.handlers['matching.getRules'] = () => new Refused('signed_out', 401);
    void startReload(app, 'rules');
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(window.location.pathname).toBe('/sign-in');
    expect(app.router.state.location.pathname).toBe('/sign-in');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.outerHTML).not.toContain('valuation');
    expect(unload()).toBe(false);
  });

  it('clears unsaved edits without asking when the account changes', async () => {
    const app = await editInHistory();
    await app.user.keyboard('{Enter}');
    app.handlers['auth.me'] = () => ({ user: otherAccount });
    app.handlers['matching.list'] = () =>
      matchPage({ project: { id: PROJECT_A, name: 'Their project' } });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByLabelText('How much valuation matters')).toBeNull();
    expect(unload()).toBe(false);
  });

  it('refreshes the same project after leaving and coming back, but keeps its new dialog open', async () => {
    const reply = deferred<unknown>();
    const { user, add, router, handlers, sent } = await edit({
      'matching.saveRules': () => reply.promise,
    });
    await add('valuation');
    await user.click(button('Save rules'));
    await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
    await act(() => router.navigate({ to: '/jobs' }));
    await screen.findByRole('heading', { name: 'Jobs', level: 1 });
    await act(() => router.navigate({ to: `/matching/${PROJECT_A}` }));
    await screen.findByText('Dana Voss');
    await user.click(button('Edit rules'));
    await screen.findByRole('region', { name: 'Skills' });
    await add('treasury');

    handlers['matching.list'] = () => matchPage({ rows: [matchRow({ name: 'New Person' })] });
    await act(async () => reply.resolve({ revision: 6 }));
    expect(await screen.findByText('New Person')).toBeInTheDocument();
    expect(sent('matching.list')).toHaveLength(3);
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByLabelText('How much treasury matters')).toBeEnabled();
  });

  it('refreshes the same project after an uncertain late reply, without saying it was saved', async () => {
    const reply = deferred<unknown>();
    const { user, add, router, handlers, sent } = await edit({
      'matching.saveRules': () => reply.promise,
    });
    await add('valuation');
    await user.click(button('Save rules'));
    await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
    await act(() => router.navigate({ to: `/matching/${PROJECT_B}` }));
    await waitFor(() => expect(sent('matching.list')).toHaveLength(2));
    await act(() => router.navigate({ to: `/matching/${PROJECT_A}` }));
    await screen.findByText('Dana Voss');
    handlers['matching.list'] = () => matchPage({ rows: [matchRow({ name: 'New Person' })] });
    await act(async () => reply.resolve(new Refused('internal_error', 500)));
    expect(await screen.findByText('New Person')).toBeVisible();
    expect(sent('matching.list').map(({ projectId }) => projectId)).toEqual([
      PROJECT_A,
      PROJECT_B,
      PROJECT_A,
      PROJECT_A,
    ]);
    expect(screen.queryByText(/rules saved|up to date/i)).toBeNull();
  });

  it('keeps the edits, and checks before retrying, if the page is hidden during a save', async () => {
    const reply = deferred<unknown>();
    const { user, add, handlers, sent } = await edit({
      'matching.saveRules': () => reply.promise,
    });
    await add('valuation');
    await user.click(button('Save rules'));
    await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
    const items = sent('matching.saveRules')[0]?.items;
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(document.body).toHaveAttribute('data-private-covered');
    // The request was stopped, so even a good reply can't be used. It may still have been saved.
    await act(async () => reply.resolve({ revision: 6 }));
    act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await waitFor(() => expect(document.body).not.toHaveAttribute('data-private-covered'));
    expect(await screen.findByText(/couldn't tell if your rules were saved/)).toBeVisible();
    expect(screen.getByLabelText('How much valuation matters')).toBeEnabled();

    handlers['matching.getRules'] = () => ({ ...rulesView({ revision: 6 }), items });
    await add('banking', 'field');
    await user.click(button('Save rules'));
    expect(
      await screen.findByText('These match the rules you tried to save earlier.'),
    ).toBeVisible();
    expect(screen.getByLabelText('How much banking matters')).toBeVisible();
    expect(sent('matching.saveRules')).toHaveLength(1);
  });

  it.each([
    ['rate_limited', 429],
    ['unknown_term', 400],
    ['unsupported_rule', 409],
  ])('never says an earlier uncertain save failed when a retry gets %s', async (reason, status) => {
    const { user, add, handlers, sent } = await edit();
    await add('valuation');
    handlers['matching.saveRules'] = () => {
      throw new TypeError('lost reply');
    };
    await user.click(button('Save rules'));
    await screen.findByText(/couldn't tell if your rules were saved/);
    handlers['matching.saveRules'] = () => new Refused(reason, status);
    await user.click(button('Save rules'));
    expect(
      await screen.findByText(/This try wasn't saved, but an earlier one might have been\./),
    ).toBeVisible();
    expect(sent('matching.saveRules')).toHaveLength(2);
    expect(screen.queryByText(/nothing was saved/i)).toBeNull();
    expect(screen.getByLabelText('How much valuation matters')).toBeEnabled();
  });

  it('saves straight away, then shows exactly what the server saved', async () => {
    const { user, add, sent, handlers } = await edit();
    const dialog = within(screen.getByRole('dialog', { name: 'Edit rules' }));
    expect(dialog.getByText(/apply to everyone on this project/)).toBeVisible();
    expect(dialog.queryByText(/credential|years|preview|review changes/i)).toBeNull();
    expect(button('Save rules')).toHaveAttribute('aria-disabled', 'true');

    await add('  VALUATION ');
    await user.selectOptions(screen.getByLabelText('How much valuation matters'), 'preferred');
    await user.click(button('Remove excel'));
    expect(screen.getByLabelText('Add a skill')).toHaveFocus();
    const hours = screen.getByLabelText(/Minimum hours available for ranking each week/);
    await user.clear(hours);
    await user.type(hours, '12');

    handlers['matching.getRules'] = () =>
      rulesView({
        revision: 6,
        items: [{ id: ruleId(8), kind: 'skill', tag: 'treasury', importance: 'required' }],
      });
    handlers['matching.list'] = () =>
      matchPage({
        rules: rulesView({
          revision: 6,
          items: [{ id: ruleId(8), kind: 'skill', tag: 'treasury', importance: 'required' }],
        }),
      });
    await user.click(button('Save rules'));
    expect(await screen.findByText(/^Rules saved\./)).toBeVisible();
    expect(sent('matching.saveRules')).toEqual([
      {
        projectId: PROJECT_A,
        expectedRevision: 5,
        items: [
          { id: ruleId(1), kind: 'skill', tag: 'financial modelling', importance: 'required' },
          { id: expect.any(String), kind: 'skill', tag: 'valuation', importance: 'preferred' },
          { id: ruleId(3), kind: 'domain', tag: 'finance', importance: 'required' },
          { id: ruleId(4), kind: 'min_weekly_hours', value: 12 },
        ],
      },
    ]);
    // What the server says, not what was typed.
    expect(await screen.findByText('Skills: treasury (required)')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent('matching.list')).toHaveLength(2);
  });

  it('only accepts listed terms, no repeats, real hours and 30 rules', async () => {
    const { add, sent } = await edit({
      'matching.getRules': () =>
        rulesView({
          items: Array.from({ length: 30 }, (_, n) => ({
            id: ruleId(n + 1),
            kind: 'skill' as const,
            tag: n === 0 ? 'excel' : `skill ${n}`,
            importance: 'required' as const,
          })),
        }),
    });
    await add('made-up skill');
    expect(await screen.findByText('Choose a skill from the list.')).toBeVisible();
    // A skill isn't a field.
    await add('excel', 'field');
    expect(await screen.findByText('Choose a field from the list.')).toBeVisible();
    await add('excel');
    expect(await screen.findByText('That skill is already listed.')).toBeVisible();
    await add('treasury');
    expect(await screen.findByText('A project can have up to 30 rules.')).toBeVisible();
    for (const value of ['0', '81', '1.5', '-1', '1e1', '100']) {
      fireEvent.change(screen.getByLabelText(/Minimum hours available for ranking/), {
        target: { value },
      });
      expect(
        screen.getByText('Enter a whole number from 1 to 80, or leave it empty.'),
      ).toBeVisible();
      fireEvent.click(button('Save rules'));
    }
    expect(sent('matching.saveRules')).toEqual([]);
  });

  it('warns that nobody can be ranked with no rules', async () => {
    const { user } = await edit({
      'matching.getRules': () =>
        rulesView({
          items: [{ id: ruleId(1), kind: 'skill', tag: 'excel', importance: 'required' }],
        }),
    });
    await user.click(button('Remove excel'));
    expect(screen.getByText(/nobody can be ranked/)).toBeVisible();
  });

  it('keeps every edit if someone else saved first, and replaces theirs only when asked', async () => {
    const { user, add, sent, handlers } = await edit();
    await add('valuation');
    handlers['matching.saveRules'] = () => new Refused('stale_revision');
    handlers['matching.getRules'] = () => new Refused('bad_request', 400);
    await user.click(button('Save rules'));
    expect(await screen.findByText(/You can't save until we can/)).toBeVisible();
    expect(button('Save rules')).toHaveAttribute('aria-disabled', 'true');

    handlers['matching.getRules'] = () =>
      rulesView({
        revision: 9,
        items: [{ id: ruleId(9), kind: 'skill', tag: 'treasury', importance: 'required' }],
      });
    await user.click(button('Load the latest rules'));
    expect(await screen.findByText('Skills: treasury (required)')).toBeVisible();
    expect(screen.getByLabelText('How much valuation matters')).toBeVisible();
    handlers['matching.saveRules'] = () => ({ revision: 10 });
    await user.click(button('Replace with my rules'));
    expect(await screen.findByText(/^Rules saved\./)).toBeVisible();
    expect(sent('matching.saveRules').map((input) => input.expectedRevision)).toEqual([5, 9]);
  });

  it('finds out that a save worked if its reply was lost', async () => {
    const { user, add, sent, handlers } = await edit();
    await add('valuation');
    handlers['matching.saveRules'] = () => {
      throw new TypeError('lost reply');
    };
    await user.click(button('Save rules'));
    expect(await screen.findByText(/couldn't tell if your rules were saved/)).toBeVisible();
    expect(screen.getByLabelText('How much valuation matters')).toBeVisible();

    const items = sent('matching.saveRules')[0]?.items;
    handlers['matching.saveRules'] = () => new Refused('stale_revision');
    handlers['matching.getRules'] = () => ({ ...rulesView({ revision: 6 }), items });
    await user.click(button('Save rules'));
    expect(await screen.findByText(/^Rules saved\./)).toBeVisible();
    expect(screen.queryByText(/Someone else saved/)).toBeNull();
    expect(sent('matching.saveRules')).toHaveLength(1);
  });

  it.each(['earlier', 'same revision', 'changed', 'check failed'])(
    'checks before retrying an uncertain save with newer edits (%s)',
    async (outcome) => {
      const { user, add, handlers, sent } = await edit();
      await add('valuation');
      handlers['matching.saveRules'] = () => {
        throw new TypeError('lost reply');
      };
      await user.click(button('Save rules'));
      await screen.findByText(/couldn't tell if your rules were saved/);
      const earlier = sent('matching.saveRules')[0]?.items;
      await add('banking', 'field');
      const count = sent('matching.getRules').length;
      const check = deferred<unknown>();
      const latest = () => {
        if (outcome === 'check failed') return new Refused('internal_error', 500);
        if (outcome === 'same revision') return rulesView();
        if (outcome === 'earlier') return { ...rulesView({ revision: 6 }), items: earlier };
        return rulesView({ revision: 7, items: [] });
      };
      handlers['matching.getRules'] = () => check.promise;
      handlers['matching.saveRules'] = () => ({ revision: 8 });
      await user.click(button('Save rules'));
      await waitFor(() => expect(sent('matching.getRules')).toHaveLength(count + 1));
      expect(sent('matching.saveRules')).toHaveLength(1);
      expect(button('Cancel')).toBeDisabled();
      expect(screen.getByLabelText('How much banking matters')).toBeDisabled();
      expect(screen.getByLabelText('Add a field')).toBeDisabled();
      handlers['matching.getRules'] = latest;
      await act(async () => check.resolve(latest()));
      if (outcome === 'same revision') {
        await screen.findByText(/^Rules saved\./);
        expect(sent('matching.saveRules')[1]).toMatchObject({
          expectedRevision: 5,
          items: expect.arrayContaining([expect.objectContaining({ tag: 'banking' })]),
        });
      } else {
        const text =
          outcome === 'earlier'
            ? 'These match the rules you tried to save earlier.'
            : outcome === 'changed'
              ? 'The saved rules have changed since you started editing.'
              : /couldn't check the latest rules/;
        expect(await screen.findByText(text)).toBeVisible();
        expect(sent('matching.saveRules')).toHaveLength(1);
        expect(screen.getByLabelText('How much banking matters')).toBeVisible();
        if (outcome === 'earlier') {
          await user.click(button('Save rules'));
          await screen.findByText(/^Rules saved\./);
          expect(sent('matching.saveRules')[1]).toMatchObject({ expectedRevision: 6 });
        }
      }
      expect(sent('matching.getRules').length).toBeGreaterThan(count);
    },
  );

  it.each([
    ['unsupported_rule', 409, /You can't fix this here/],
    ['unknown_term', 400, /One of the rules can't be used/],
    ['invalid_input', 400, /One of the rules can't be used/],
    ['rate_limited', 429, /Too many attempts.*Nothing was saved/],
  ])('keeps the edits after %s, and shows nothing private', async (reason, status, text) => {
    const { user, add, handlers } = await edit();
    await add('valuation');
    handlers['matching.saveRules'] = () => new Refused(reason, status);
    await user.click(button('Save rules'));
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.getByLabelText('How much valuation matters')).toBeVisible();
    expect(document.body.textContent).not.toContain(PRIVATE);
  });

  it('asks before closing with changes, and keeps nothing after they’re discarded', async () => {
    const { user, add } = await edit();
    await user.click(button('Cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(button('Edit rules'));
    await screen.findByRole('region', { name: 'Skills' });
    await add('valuation');
    await user.keyboard('{Escape}');
    expect(await screen.findByText('Close without saving?')).toBeVisible();
    await user.click(button('Keep editing'));
    expect(screen.getByLabelText('How much valuation matters')).toBeVisible();
    await user.click(button('Cancel'));
    await user.click(button('Discard changes'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const stored = [localStorage, sessionStorage].flatMap((storage) => Object.values(storage));
    expect(stored.join(' ')).not.toContain('valuation');
    await user.click(button('Edit rules'));
    await screen.findByLabelText('How much excel matters');
    expect(screen.queryByLabelText('How much valuation matters')).toBeNull();
  });

  it('never listens for the tab closing, with edits, during a save or afterwards', async () => {
    const listen = vi.spyOn(window, 'addEventListener');
    onTestFinished(() => listen.mockRestore());
    const save = deferred<unknown>();
    // This uses memory history, because the router's browser history has its own listener.
    const { user, add, sent, unmount } = await edit({ 'matching.saveRules': () => save.promise });
    const check = () => {
      expect(unload()).toBe(false);
      expect(listen.mock.calls.filter(([type]) => type === 'beforeunload')).toEqual([]);
      expect(window.onbeforeunload ?? null).toBeNull();
    };
    check();
    await user.type(screen.getByLabelText('Add a skill'), 'valuation');
    check();
    await add('valuation');
    check();
    await user.click(button('Save rules'));
    await waitFor(() => expect(sent('matching.saveRules')).toHaveLength(1));
    check();
    await act(async () => save.resolve({ revision: 6 }));
    await screen.findByText(/^Rules saved\./);
    check();
    unmount();
    check();
  });

  it('never stops the tab closing, with or without changes, or after leaving', async () => {
    window.history.replaceState(null, '', `/matching/${PROJECT_A}`);
    const history = createBrowserHistory();
    onTestFinished(() => {
      history.destroy();
      window.history.replaceState(null, '', '/');
    });
    const { router, add, unmount } = await edit({}, history);
    expect(unload()).toBe(false);
    await add('valuation');
    expect(unload()).toBe(false);
    await act(async () => {
      void router.navigate({ to: '/jobs' });
    });
    expect(await screen.findByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
    expect(unload()).toBe(false);
    unmount();
    expect(unload()).toBe(false);
  });

  it('removes the changes without asking when the account signs out', async () => {
    const { add, handlers } = await edit();
    await add('valuation');
    handlers['auth.me'] = () => ({ user: null });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(screen.queryByText('valuation')).toBeNull();
  });
});

describe('losing access', () => {
  const hidden = [
    'Dana Voss',
    'Financial model evaluation',
    '72.1',
    'financial modelling',
    'valuation',
    'Ready to invite',
    'showing 1 to',
    STAFFING_NOTE,
    STAFFING_LINK,
    `href="${staffingHref(PROJECT_A)}"`,
  ];
  const paths = [`/matching/${PROJECT_A}`, staffingHref(PROJECT_A)];

  async function show(path = paths[0] ?? '', over: Record<string, Handler> = {}) {
    const user = userEvent.setup();
    const app = openApp(path, over);
    expect(await screen.findByText('Dana Voss')).toBeVisible();
    // The note and link are there first, so clearing them means something.
    expectStaffingNote(path === paths[0] ? PROJECT_A : null, rankingIn(path));
    return { ...app, user };
  }
  async function editRules(user: ReturnType<typeof userEvent.setup>) {
    await user.click(button('Edit rules'));
    await screen.findByRole('region', { name: 'Skills' });
    await user.type(screen.getByLabelText('Add a skill'), 'valuation{Enter}');
    expect(screen.getByLabelText('How much valuation matters')).toBeVisible();
  }

  it.each(
    paths.flatMap((path) =>
      [
        ['matching.list', 'matches', false] as const,
        ['matching.getRules', 'rules', false] as const,
        ['matching.getRules', 'rules-editor', true] as const,
        ['matching.listTerms', 'rule-options', true] as const,
      ].flatMap((request) =>
        refusals.map((reply) => [path, ...request, reply.status, reply.reason, reply] as const),
      ),
    ),
  )(
    'on %s, clears everything when %s (%s, editor open %s) gets %s %s',
    async (path, name, key, isEditing, _status, _reason, reply) => {
      const app = await show(path);
      if (isEditing) await editRules(app.user);
      app.handlers[name] = () => reply;
      await reload(app, key);
      await expectNoAccess(app, hidden);
      expect(document.body).not.toHaveTextContent(PRIVATE);
    },
  );

  it.each(refusals)(
    'clears page 1 when page 2 is refused, and ignores late replies (%#)',
    async (reply) => {
      const app = await show(undefined, {
        'matching.list': () => matchPage({ nextCursor: 'next-1' }),
      });
      const late = deferred<unknown>();
      app.handlers['matching.getRules'] = () => late.promise;
      void startReload(app, 'rules');
      await waitFor(() => expect(app.sent('matching.getRules')).toHaveLength(2));
      app.handlers['matching.list'] = () => reply;
      await app.user.click(button('Next page'));
      await expectNoAccess(app, hidden);
      await act(async () => late.resolve(rulesView()));
      await expectNoAccess(app, hidden);
    },
  );

  it('ignores a late page for another group after the rules are refused', async () => {
    const late = deferred<unknown>();
    const app = await show(undefined, {
      'matching.list': ({ group }) => (group === 'ranked' ? matchPage() : late.promise),
    });
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 403);
    await app.user.click(screen.getByRole('tab', { name: /Needs checking/ }));
    await waitFor(() => expect(app.sent('matching.list')).toHaveLength(2));
    await reload(app, 'rules');
    await expectNoAccess(app, hidden);
    await act(async () => late.resolve(matchPage({ rows: [matchRow({ name: 'Late Person' })] })));
    await expectNoAccess(app, [...hidden, 'Late Person']);
  });

  it('brings nothing back in another account until that account has loaded the ranking', async () => {
    const app = await show();
    const late = deferred<unknown>();
    app.handlers['matching.list'] = () => late.promise;
    void startReload(app, 'matches');
    await waitFor(() => expect(app.sent('matching.list')).toHaveLength(2));
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 403);
    await reload(app, 'rules');
    await expectNoAccess(app, hidden);

    const next = deferred<unknown>();
    app.handlers['matching.list'] = () => next.promise;
    app.handlers['matching.getRules'] = () => next.promise;
    app.handlers['auth.me'] = () => ({
      user: { ...account, id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd', fullName: 'Taylor Example' },
    });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
    await waitFor(() => expect(app.sent('matching.list')).toHaveLength(3));
    // The old account's reply arrives now.
    await act(async () => late.resolve(matchPage()));
    for (const text of hidden) expect(document.body.outerHTML).not.toContain(text);
    await act(async () => next.resolve(new Refused('wrong_role', 403)));
    await expectNoAccess(app, hidden);
  });

  it('only shows new data after Try again proves access', async () => {
    const app = await show();
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 403);
    await reload(app, 'rules');
    await expectNoAccess(app, hidden);

    for (const reply of [
      new Refused('wrong_site', 403),
      new Refused('', 401),
      new Refused('x', 500),
    ]) {
      const check = deferred<unknown>();
      app.handlers['matching.listProjects'] = () => check.promise;
      const before = app.requests();
      await app.user.click(button('Try again'));
      await waitFor(() => expect(app.requests()).toEqual([...before, 'matching.listProjects']));
      expect(document.body).not.toHaveTextContent('Dana Voss');
      await act(async () => check.resolve(reply));
      await expectNoAccess(app, hidden);
      await waitFor(() => expect(button('Try again')).not.toHaveAttribute('aria-disabled'));
    }
    expect(screen.getByText(/We couldn't check your access/)).toBeVisible();

    const next = deferred<unknown>();
    app.handlers['matching.listProjects'] = () => ({ projects: [], more: false });
    app.handlers['matching.getRules'] = () => rulesView();
    app.handlers['matching.list'] = () => next.promise;
    await app.user.click(button('Try again'));
    await waitFor(() => expect(app.sent('matching.list')).toHaveLength(2));
    expect(document.body).not.toHaveTextContent('Dana Voss');
    await act(async () => next.resolve(matchPage({ rows: [matchRow({ name: 'New Person' })] })));
    expect(await screen.findByText('New Person')).toBeVisible();
    expectStaffingNote(PROJECT_A);
  });

  it('keeps Try again refused if access is lost again while it checks', async () => {
    const app = await show();
    const save = deferred<unknown>();
    app.handlers['matching.saveRules'] = () => save.promise;
    await editRules(app.user);
    await app.user.click(button('Save rules'));
    await waitFor(() => expect(app.sent('matching.saveRules')).toHaveLength(1));
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 403);
    await reload(app, 'rules');
    await expectNoAccess(app, hidden);
    const check = deferred<unknown>();
    app.handlers['matching.listProjects'] = () => check.promise;
    await app.user.click(button('Try again'));
    await waitFor(() => expect(app.sent('matching.listProjects')).toHaveLength(1));
    // The earlier save is refused after this check started.
    await act(async () => save.resolve(new Refused('wrong_role', 403)));
    await act(async () => check.resolve({ projects: [], more: false }));
    await expectNoAccess(app, hidden);
  });

  it.each(refusals)(
    'clears the editor if its save is refused, without saying what happened to it (%#)',
    async (reply) => {
      const app = await show();
      await editRules(app.user);
      app.handlers['matching.saveRules'] = () => reply;
      await app.user.click(button('Save rules'));
      await expectNoAccess(app, hidden);
      expect(screen.getByText(/the save may still go through/)).toBeVisible();
      expect(document.body).not.toHaveTextContent(/nothing was saved|wasn't saved|save failed/i);
    },
  );

  it.each(refusals)(
    'clears the editor if checking an uncertain save is refused, and sends nothing more (%#)',
    async (reply) => {
      const app = await show();
      await editRules(app.user);
      app.handlers['matching.saveRules'] = () => {
        throw new TypeError('lost reply');
      };
      await app.user.click(button('Save rules'));
      await screen.findByText(/couldn't tell if your rules were saved/);
      app.handlers['matching.getRules'] = () => reply;
      await app.user.click(button('Save rules'));
      await expectNoAccess(app, hidden);
      expect(app.sent('matching.saveRules')).toHaveLength(1);
    },
  );

  it('keeps a running save uncertain, and its late success brings nothing back', async () => {
    const app = await show();
    const save = deferred<unknown>();
    await editRules(app.user);
    app.handlers['matching.saveRules'] = () => save.promise;
    await app.user.click(button('Save rules'));
    await waitFor(() => expect(app.sent('matching.saveRules')).toHaveLength(1));
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 403);
    await reload(app, 'rules');
    await expectNoAccess(app, hidden);
    expect(screen.getByText(/the save may still go through/)).toBeVisible();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    await act(async () => save.resolve({ revision: 6 }));
    await expectNoAccess(app, hidden);
    expect(document.body).not.toHaveTextContent(/Rules saved/);
  });

  it('shows none of the old edits to another account, and ignores the old save', async () => {
    const app = await show();
    const save = deferred<unknown>();
    await editRules(app.user);
    app.handlers['matching.saveRules'] = () => save.promise;
    await app.user.click(button('Save rules'));
    await waitFor(() => expect(app.sent('matching.saveRules')).toHaveLength(1));
    app.handlers['matching.list'] = () => matchPage({ rows: [matchRow({ name: 'New Person' })] });
    app.handlers['auth.me'] = () => ({
      user: { ...account, id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd', fullName: 'Taylor Example' },
    });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
    expect(await screen.findByText('New Person')).toBeVisible();
    const before = app.requests();
    // This refusal is for the old account, so it says nothing about this one.
    await act(async () => save.resolve(new Refused('wrong_role', 403)));
    expect(screen.getByText('New Person')).toBeVisible();
    expect(screen.queryByText("You don't have access to this")).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(app.requests()).toEqual(before);
  });

  it.each<[string, Handler]>([...ordinaryErrors, ['a 404', () => new Refused('not_found', 404)]])(
    'keeps the ranking when reloading the rules gets %s',
    async (_why, reply) => {
      const app = await show();
      app.handlers['matching.getRules'] = reply;
      await reload(app, 'rules');
      expect(screen.getByText('Dana Voss')).toBeVisible();
      expect(screen.queryByText("You don't have access to this")).toBeNull();
      expectStaffingNote(PROJECT_A);
    },
  );

  it.each(ordinaryErrors)(
    'keeps the project, note and link when reloading the ranking gets %s',
    async (_why, reply) => {
      const app = await show();
      app.handlers['matching.list'] = reply;
      await reload(app, 'matches');
      expect(await screen.findByText("We couldn't load this ranking")).toBeVisible();
      expect(
        screen.getByRole('heading', { name: 'Matches: Financial model evaluation' }),
      ).toBeVisible();
      expect(screen.queryByText("You don't have access to this")).toBeNull();
      expectStaffingNote(PROJECT_A);
    },
  );

  it('clears everything for a 404 that means access has ended', async () => {
    const app = await show();
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 404);
    await reload(app, 'rules');
    await expectNoAccess(app, hidden);
  });

  it.each(refusals)(
    'clears the list of projects if loading it again is refused (%#)',
    async (reply) => {
      const app = openApp('/projects', {
        'matching.listProjects': () => ({
          projects: [{ id: PROJECT_A, name: 'Private project', status: 'active' }],
          more: false,
        }),
      });
      expect(await screen.findByText('Private project')).toBeVisible();
      app.handlers['matching.listProjects'] = () => reply;
      await reload(app, 'projects');
      await expectNoAccess(app, ['Private project']);
    },
  );

  it.each(refusals)(
    "clears the pipeline strand's projects table by the same rule (%#)",
    async (reply) => {
      const table = {
        id: PROJECT_A,
        name: 'Private table project',
        clientName: 'Private client',
        status: 'active',
        startsOn: null,
        endsOn: null,
        jobCount: 1,
        activeCount: 0,
        headcountTarget: null,
        pendingInvites: 0,
      };
      const app = openApp('/projects', { 'projects.opsList': () => ({ projects: [table] }) });
      expect(await screen.findByText('Private client')).toBeVisible();
      app.handlers['projects.opsList'] = () => reply;
      await act(() => queryClient(app).invalidateQueries({ queryKey: ['projects'] }));
      await expectNoAccess(app, ['Private table project', 'Private client']);
      expect(
        queryClient(app)
          .getQueryCache()
          .findAll({ queryKey: ['projects'] }),
      ).toEqual([]);
    },
  );
});

describe('losing access on the staffing page', () => {
  const READY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const names = ['Dana Voss', 'Financial model evaluation', 'Ready Person', 'Assigned Person'];
  const agreed = {
    rateMinor: 5000,
    currency: 'GBP',
    rateUnit: 'hour',
    hoursPerWeek: 10,
    startsOn: null,
  };
  const project = { id: PROJECT_A, name: 'Financial model evaluation' };
  const replies = (): Record<string, Handler> => ({
    'staffing.readyExperts': () => ({
      project: { ...project, status: 'active' },
      items: [{ expertId: READY, fullName: 'Ready Person', jobTitle: 'Reviewer' }],
      nextCursor: null,
    }),
    'staffing.assignments': () => ({
      project,
      items: [
        {
          assignmentId: ruleId(90),
          jobTitle: 'Reviewer',
          terms: agreed,
          assignedAt: '2026-12-01T22:30:00.123456Z',
          expertId: OMAR,
          fullName: 'Assigned Person',
        },
      ],
      nextCursor: null,
    }),
    'staffing.preview': () => ({
      project,
      person: { id: READY, fullName: 'Ready Person' },
      result: {
        status: 'can_assign',
        jobTitle: 'Reviewer',
        expected: { applicationId: ruleId(91), consentId: ruleId(92), terms: agreed },
      },
    }),
  });

  /** The whole page with real people in every part, and someone's review open. */
  async function showAll() {
    const user = userEvent.setup();
    const app = openApp(staffingHref(PROJECT_A), replies());
    expect(await screen.findByText('Dana Voss')).toBeVisible();
    expect(await screen.findByText('Assigned Person')).toBeVisible();
    await user.click(await screen.findByRole('button', { name: 'Review Ready Person' }));
    const assign = await screen.findByRole('button', { name: 'Assign Ready Person' });
    await waitFor(() => expect(assign).not.toHaveAttribute('aria-disabled'));
    return { ...app, user, assign };
  }
  type Shown = Awaited<ReturnType<typeof showAll>>;
  const reloadStaffing = (app: Shown, part: string) =>
    act(() =>
      queryClient(app).invalidateQueries({
        queryKey: ['pipeline', 'staffing', PROJECT_A, part],
      }),
    );
  const staffingCache = (app: Shown) =>
    queryClient(app)
      .getQueryCache()
      .findAll({ queryKey: ['pipeline', 'staffing'] });

  it.each(refusals)('a refused ranking also clears the staffing people (%#)', async (reply) => {
    const app = await showAll();
    app.handlers['matching.list'] = () => reply;
    await reload(app, 'matches');
    await expectNoAccess(app, names);
    expect(staffingCache(app)).toEqual([]);
  });

  it.each(
    [
      ['staffing.readyExperts', 'ready'],
      ['staffing.assignments', 'assignments'],
      ['staffing.preview', 'preview'],
    ].flatMap(([name = '', part = '']) =>
      refusals.map((reply) => [name, part, reply.status, reply.reason, reply] as const),
    ),
  )('%s (%s) clears the whole page when it gets %s %s', async (name, part, _s, _r, reply) => {
    const app = await showAll();
    app.handlers[name] = () => reply;
    await reloadStaffing(app, part);
    await expectNoAccess(app, names);
    expect(staffingCache(app)).toEqual([]);
  });

  it.each(refusals)('a refused assignment clears the whole page (%#)', async (reply) => {
    const app = await showAll();
    app.handlers['staffing.assign'] = () => reply;
    await app.user.click(app.assign);
    await expectNoAccess(app, names);
    expect(staffingCache(app)).toEqual([]);
    expect(app.sent('staffing.assign')).toHaveLength(1);
  });

  it('says a running assignment may still be saved, and its late success brings nothing back', async () => {
    const app = await showAll();
    const late = deferred<unknown>();
    app.handlers['staffing.assign'] = () => late.promise;
    await app.user.click(app.assign);
    await waitFor(() => expect(app.sent('staffing.assign')).toHaveLength(1));
    app.handlers['matching.getRules'] = () => new Refused('wrong_role', 403);
    await reload(app, 'rules');
    await expectNoAccess(app, names);
    expect(screen.getByText(/assignment or saved rules, they may still go through/)).toBeVisible();
    await act(async () =>
      late.resolve({ expertId: READY, status: 'assigned', assignmentId: ruleId(93) }),
    );
    await settle();
    await expectNoAccess(app, names);
    expect(staffingCache(app)).toEqual([]);
  });

  it('only shows either part again after Try again proves access', async () => {
    const app = await showAll();
    app.handlers['staffing.assignments'] = () => new Refused('wrong_role', 403);
    await reloadStaffing(app, 'assignments');
    await expectNoAccess(app, names);

    app.handlers['matching.listProjects'] = () => new Refused('wrong_role', 403);
    await app.user.click(button('Try again'));
    await waitFor(() => expect(app.sent('matching.listProjects')).toHaveLength(1));
    await settle();
    await expectNoAccess(app, names);

    Object.assign(app.handlers, replies());
    app.handlers['matching.listProjects'] = () => ({ projects: [], more: false });
    await app.user.click(button('Try again'));
    expect(await screen.findByText('Dana Voss')).toBeVisible();
    expect(await screen.findByText('Ready Person')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Assign Ready Person' })).toBeNull();
  });

  it('clears the ranking too when staffing says the project is unavailable', async () => {
    const app = await showAll();
    app.handlers['staffing.readyExperts'] = () => new Refused('not_found', 404);
    await reloadStaffing(app, 'ready');
    expect(await screen.findByText("You can no longer see this project's staffing.")).toBeVisible();
    for (const text of names) expect(document.body.outerHTML).not.toContain(text);
    expect(staffingCache(app)).toEqual([]);
    await settle();
    expect(
      queryClient(app)
        .getQueryCache()
        .findAll({ queryKey: ['talent', 'matches', PROJECT_A] }),
    ).toEqual([]);
  });

  it.each(ordinaryErrors)('keeps both parts when staffing gets %s', async (_why, reply) => {
    const app = await showAll();
    app.handlers['staffing.assignments'] = reply;
    await reloadStaffing(app, 'assignments');
    expect(await screen.findByText(/This list may be out of date/)).toBeVisible();
    for (const text of names) expect(document.body).toHaveTextContent(text);
    expect(screen.queryByText("You don't have access to this")).toBeNull();
  });
});

describe('the staffing note', () => {
  // The ranking links to the staffing page, unless it's already on it.
  const places: [string, string | null][] = [
    [`/matching/${PROJECT_A}`, PROJECT_A],
    [staffingHref(PROJECT_A), null],
  ];
  const twoPeople = () =>
    matchPage({
      rows: [matchRow(), matchRow({ expertId: OMAR, name: 'Omar Field', position: 2 })],
      nextCursor: 'next-1',
    });

  it.each(
    places.flatMap(([path, linked]) =>
      staffingReplies.map(([why, reply]) => [path, why, linked, reply] as const),
    ),
  )(
    'on %s, never asks about staffing, even if the reply would be %s',
    async (path, _why, linked, reply) => {
      const { requests } = openApp(path, {
        'matching.list': twoPeople,
        'matching.checkStaffing': reply,
        'staffing.check': reply,
      });
      expect(await screen.findByText('Omar Field')).toBeVisible();
      // Gives a request, and a late reply to it, time to happen.
      await act(() => new Promise((done) => setTimeout(done, 100)));
      expect(screen.getByText('Dana Voss')).toBeVisible();
      expect(requests()).toContain('matching.list');
      expectStaffingNote(linked, rankingIn(path));
    },
  );

  it.each(
    places.flatMap(([path, linked]) =>
      [
        [
          'an empty list',
          () => matchPage({ rows: [], counts: { ranked: 0, needs_checking: 0, excluded: 0 } }),
          'No one is ranked yet',
        ] as const,
        [
          'an empty list with people in another group',
          () => matchPage({ rows: [], counts: { ranked: 0, needs_checking: 1, excluded: 0 } }),
          'No one is ranked yet',
        ] as const,
        [
          'no usable rules',
          () => new Refused('no_usable_rules', 412),
          'This project has no usable rules',
        ] as const,
        ['changed results', () => new Refused('results_changed'), 'The results changed'] as const,
        ...ordinaryErrors.map(
          ([why, reply]) => [why, reply, "We couldn't load this ranking"] as const,
        ),
      ].map(([why, reply, title]) => [path, why, linked, reply, title] as const),
    ),
  )('on %s, shows once with %s', async (path, _why, linked, reply, title) => {
    openApp(path, { 'matching.list': reply });
    // Some errors are tried once more first.
    expect(await screen.findByText(title, undefined, { timeout: 3000 })).toBeVisible();
    expectStaffingNote(linked, rankingIn(path));
  });

  it.each(places)(
    'on %s, shows once after changing page or group and refreshing',
    async (path, linked) => {
      const user = userEvent.setup();
      const { sent } = openApp(path, {
        'matching.list': ({ cursor, group }) =>
          cursor === undefined && group === 'ranked'
            ? twoPeople()
            : matchPage({ rows: [matchRow({ name: `${String(group)} ${String(cursor)}` })] }),
      });
      await screen.findByText('Omar Field');
      expectStaffingNote(linked, rankingIn(path));
      await user.click(button('Next page'));
      await screen.findByText('ranked next-1');
      expectStaffingNote(linked, rankingIn(path));
      await user.click(screen.getByRole('tab', { name: /Needs checking/ }));
      await screen.findByText('needs_checking undefined');
      expectStaffingNote(linked, rankingIn(path));
      await user.click(screen.getByRole('tab', { name: /^Ranked/ }));
      await screen.findByText('Omar Field');
      const before = sent('matching.list').length;
      await user.click(within(rankingIn(path)).getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(sent('matching.list')).toHaveLength(before + 1));
      await screen.findByText('Omar Field');
      expectStaffingNote(linked, rankingIn(path));
    },
  );

  it('never links to the last project after moving to another one', async () => {
    const next = deferred<unknown>();
    const { router, sent } = open({
      'matching.list': ({ projectId }) => (projectId === PROJECT_A ? matchPage() : next.promise),
    });
    await screen.findByText('Dana Voss');
    expectStaffingNote(PROJECT_A);
    await act(() => router.navigate({ to: `/matching/${PROJECT_B}` }));
    await waitFor(() => expect(sent('matching.list')).toHaveLength(2));
    expect(document.body.outerHTML).not.toContain(staffingHref(PROJECT_A));
    expect(document.body.outerHTML).not.toContain('Financial model evaluation');
    await act(async () =>
      next.resolve(matchPage({ project: { id: PROJECT_B, name: 'Project B' } })),
    );
    await screen.findByRole('heading', { name: 'Matches: Project B' });
    expectStaffingNote(PROJECT_B);
    expect(document.body.outerHTML).not.toContain(staffingHref(PROJECT_A));
  });

  it('doesn’t link to a project that can’t be found', async () => {
    open({ 'matching.list': () => new Refused('project_not_found', 404) });
    expect(await screen.findByText("We couldn't find this ranking")).toBeVisible();
    expectStaffingNote(null);
  });

  it('doesn’t link the staffing page to itself when its address ends with a slash', async () => {
    openApp(`${staffingHref(PROJECT_A)}/`);
    const region = await screen.findByRole('region', { name: 'Candidate ranking' });
    await within(region).findByText('Dana Voss');
    expectStaffingNote(null, region);
  });
});
