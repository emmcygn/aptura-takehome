// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createBrowserHistory, type RouterHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { account } from '../../test/network';
import ProjectsSlot from './projects.slot';
import { BLOCKER_LABELS } from './staffing-status';
import {
  DANA,
  OMAR,
  PRIVATE,
  PROJECT_A,
  PROJECT_B,
  Refused,
  deferred,
  matchPage,
  matchRow,
  openApp,
  ruleId,
  rulesView,
  staffing,
  type Handler,
} from './talent-test-support';

const open = (over: Record<string, Handler> = {}, projectId = PROJECT_A) =>
  openApp(`/matching/${projectId}`, over);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

describe('the ranking', () => {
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
    expect(rules.getByText('Minimum free hours a week: 10')).toBeVisible();
    expect(rules.queryByText(/weren't used/)).toBeNull();

    expect(screen.getByText(/It doesn't decide anything/)).toBeVisible();
    expect(screen.getByText(/It doesn't use CVs/)).toBeVisible();
    expect(document.body.textContent).not.toMatch(
      /\b(hire|hired|reject|rejected|winner|domains?|credentials?)\b/i,
    );
  });

  it('shows unknown hours, checks and unfinished onboarding, and if points don’t add up', async () => {
    open({
      'matching.list': () =>
        matchPage({
          rows: [
            matchRow({
              score: 80,
              freeHours: null,
              onboarded: false,
              checks: [
                { key: 'hours', state: 'unknown', label: 'Free hours aren’t known.' },
                { key: 'already_assigned', state: 'fail', label: 'Already on this project.' },
              ],
            }),
          ],
        }),
    });
    expect(await screen.findByText('Hours not known')).toBeVisible();
    expect(screen.getByText('Onboarding not finished')).toBeVisible();
    const checks = screen.getByRole('list', { name: 'Checks to look at' });
    expect(checks).toHaveTextContent('Needs checkingFree hours aren’t known.');
    expect(checks).toHaveTextContent('Not metAlready on this project.');
    fireEvent.click(button(/^Why\?/));
    expect(screen.getByText(/don't add up to the score/)).toBeVisible();
  });

  it('says how many project tags weren’t used, without showing them', async () => {
    open({ 'matching.getRules': () => rulesView({ source: 'project', revision: 0, ignored: 2 }) });
    expect(await screen.findByText(/Some of this project's tags weren't used \(2\)/)).toBeVisible();
    expect(screen.getByText(/come from the project's own skills and fields/)).toBeVisible();
  });

  it('says if it can’t load the rules, instead of suggesting every tag was used', async () => {
    const { handlers } = open({ 'matching.getRules': () => new Refused('bad_request', 400) });
    expect(
      await screen.findByText(/can't show them or say if any project tags weren't used/),
    ).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Rules in use' })).toBeNull();
    handlers['matching.getRules'] = () => rulesView({ ignored: 1, source: 'project' });
    fireEvent.click(button('Load the rules'));
    expect(await screen.findByText(/weren't used \(1\)/)).toBeVisible();
  });

  it('ranks nobody without usable rules, and lets ops add some', async () => {
    open({
      'matching.list': () => new Refused('no_usable_rules', 412),
      'matching.getRules': () =>
        rulesView({ source: 'project', revision: 0, ignored: 3, items: [] }),
    });
    expect(await screen.findByText('This project has no usable rules')).toBeVisible();
    expect(await screen.findByText(/weren't used \(3\)/)).toBeVisible();
    expect(screen.getByText('No rules')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Dana Voss' })).toBeNull();
    expect(screen.queryByText('No one is ranked yet')).toBeNull();
    expect(document.body.textContent).not.toContain(PRIVATE);
    fireEvent.click(button('Add rules'));
    expect(await screen.findByRole('region', { name: 'Skills' })).toBeVisible();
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

  it('asks for the other groups, and for people still onboarding', async () => {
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
    await user.click(screen.getByRole('tab', { name: /Not available for this project/ }));
    expect(await screen.findByText('excluded without')).toBeVisible();
    await user.click(
      screen.getByRole('checkbox', { name: "Include people who haven't finished onboarding" }),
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
    const hours = screen.getByLabelText(/Minimum free hours a week/);
    await user.clear(hours);
    await user.type(hours, '12');

    handlers['matching.getRules'] = () =>
      rulesView({
        revision: 6,
        items: [{ id: ruleId(8), kind: 'skill', tag: 'treasury', importance: 'required' }],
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
      fireEvent.change(screen.getByLabelText(/Minimum free hours/), { target: { value } });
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
  });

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

  it('warns before leaving the page or tab with changes, and not without them', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // Only real browser history listens for the tab closing.
    window.history.replaceState(null, '', `/matching/${PROJECT_A}`);
    const history = createBrowserHistory();
    onTestFinished(() => {
      history.destroy();
      window.history.replaceState(null, '', '/');
    });
    const { router, add } = await edit({}, history);
    expect(unload()).toBe(false);
    await add('valuation');
    expect(unload()).toBe(true);
    await act(async () => {
      void router.navigate({ to: '/jobs' });
    });
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe(`/matching/${PROJECT_A}`);
    expect(screen.getByLabelText('How much valuation matters')).toBeVisible();

    confirm.mockReturnValue(true);
    await act(async () => {
      void router.navigate({ to: '/jobs' });
    });
    expect(await screen.findByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
    expect(unload()).toBe(false);
    await act(() => router.navigate({ to: '/projects' }));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('removes the changes without asking when the account signs out', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { add, handlers } = await edit();
    await add('valuation');
    handlers['auth.me'] = () => ({ user: null });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(screen.queryByText('valuation')).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('staffing', () => {
  const terms = {
    rateMinor: 4000,
    currency: 'USD',
    rateUnit: 'hour',
    hoursPerWeek: 10,
    startsOn: '2026-12-14',
  };
  const consent = (over: Record<string, unknown> = {}) => ({
    consent: {
      id: 'consent-1',
      source: 'offer',
      expiresAt: '2026-12-20T00:00:00.000Z',
      terms: { ...terms, ...over },
    },
    expected: { applicationId: 'a', consentId: 'consent-1', terms },
    headcount: { active: 3, target: 5 },
  });
  const check = (over: Record<string, unknown>): Record<string, Handler> => ({
    'matching.checkStaffing': () => [staffing(DANA, over)],
  });
  const box = () => screen.getByRole('group', { name: 'Staffing status' });

  it('checks the people on show, and only says what that check says', async () => {
    const { sent } = open({
      'matching.list': () =>
        matchPage({
          rows: [matchRow(), matchRow({ expertId: OMAR, name: 'Omar Field', position: 2 })],
        }),
      'matching.checkStaffing': () => [
        staffing(OMAR, { status: 'needs_renewal', steps: ['identity', 'contract'] }),
        staffing(DANA, { status: 'needs_test', assessmentIds: ['t1', 't2'] }),
      ],
    });
    expect(await screen.findByText('They need to finish 2 tests for this project.')).toBeVisible();
    expect(screen.getByText('Needs renewing: identity check and contract.')).toBeVisible();
    expect(sent('matching.checkStaffing')).toEqual([
      { projectId: PROJECT_A, expertIds: [DANA, OMAR] },
    ]);
    expect(screen.queryByRole('button', { name: /assign|invite/i })).toBeNull();
  });

  it.each([
    ['hour', {}, 'US$40 per hour', false],
    ['task', { rateMinor: 1250, hoursPerWeek: null }, 'US$12.50 per task', true],
    ['case', { rateMinor: 1250, hoursPerWeek: null }, 'US$12.50 per case', true],
  ])('shows accepted terms with pay per %s', async (rateUnit, over, pay, isVolume) => {
    open(check({ status: 'can_assign_now', ...consent({ rateUnit, ...over }) }));
    await screen.findByText('Ready to assign');
    expect(box()).toHaveTextContent(pay);
    expect(box()).toHaveTextContent('3 of 5 places filled');
    expect(within(box()).queryByText(/doesn't promise an amount of work/) !== null).toBe(isVolume);
    expect(within(box()).getByRole('link')).toHaveAttribute(
      'href',
      `/projects/${PROJECT_A}/staffing`,
    );
    expect(within(box()).queryByRole('button')).toBeNull();
  });

  it.each([
    ['can_invite', {}, 'Ready to invite'],
    ['needs_consent', {}, 'Needs offer consent'],
    ['already_invited', { invitationId: 'i' }, 'Already invited'],
    ['already_assigned', { assignmentId: 'a' }, 'Already assigned'],
  ])('shows %s', async (status, extra, label) => {
    open(check({ status, ...extra }));
    expect(await screen.findByText(label)).toBeVisible();
  });

  it.each(Object.entries(BLOCKER_LABELS))('explains %s in plain words', async (reason, label) => {
    open(
      check({
        status: 'not_eligible',
        reason,
        ...(reason === 'project_full' ? consent() : {}),
      }),
    );
    await waitFor(() => expect(box()).toHaveTextContent(label));
    expect(box().textContent).not.toContain('_');
  });

  it.each([
    '//evil.test/staffing',
    'https://evil.test/staffing',
    'javascript:alert(1)',
    '/\\evil.test',
    'staffing',
    '',
  ])('doesn’t link to the unsafe address "%s"', async (staffingUrl) => {
    open(check({ status: 'can_invite', staffingUrl }));
    await screen.findByText('Ready to invite');
    expect(within(box()).queryByRole('link')).toBeNull();
  });

  it.each<[string, unknown]>([
    ['it’s about someone else', [staffing(OMAR)]],
    ['it’s empty', []],
    ['the status is new', [staffing(DANA, { status: 'something_new' })]],
    ['it isn’t a list', { unexpected: true }],
    ['it fails', new Refused('bad_request', 400)],
  ])('says staffing can’t be checked if %s, then tries again', async (_why, reply) => {
    const { handlers } = open({ 'matching.checkStaffing': () => reply });
    expect(await screen.findByText("Can't be checked right now")).toBeVisible();
    expect(screen.getByText('Dana Voss')).toBeVisible();
    handlers['matching.checkStaffing'] = () => [staffing(DANA)];
    fireEvent.click(within(box()).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Ready to invite')).toBeVisible();
  });
});
