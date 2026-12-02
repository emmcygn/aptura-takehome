import { createMemoryHistory, type RouterHistory } from '@tanstack/react-router';
import { act, render, screen, within } from '@testing-library/react';
import { expect, onTestFinished, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, requestId, wireReply } from '../../test/network';
import type { MatchPage, MatchRow, OpsProfile, RulesView, TermOptions } from './talent-types';

/*
 * Fake API replies for the Talent tests, with types from the real API. Only
 * `fetch` is fake: the router, session, API client and caches are all real.
 */

export const PROJECT_A = '11111111-1111-4111-8111-111111111111';
export const PROJECT_B = '22222222-2222-4222-8222-222222222222';
export const DANA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const OMAR = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const ruleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A refusal from the API. Its message must never be shown. */
export class Refused {
  constructor(
    readonly reason: string,
    readonly status = 409,
  ) {}
}
export const PRIVATE = 'PRIVATE SERVER TEXT';

type Input = Record<string, unknown>;
export type Handler = (input: Input) => unknown;

export const defaults = (): Record<string, Handler> => ({
  'auth.me': () => ({ user: account }),
  'matching.list': () => matchPage(),
  'matching.checkStaffing': ({ expertIds }) =>
    (expertIds as string[]).map((expertId) => staffing(expertId)),
  'matching.getRules': () => rulesView(),
  'matching.listProjects': () => ({ projects: [], more: false }),
  'matching.listTerms': () => terms,
  'matching.saveRules': () => ({ revision: 6 }),
  'profiles.getForOps': () => opsProfile(),
});

/** Its answers can be wrong, so a test fails if a page ever asks, whatever the reply would be. */
const STAFFING_REQUEST = /checkStaffing|staffing\.check/i;

/** Opens a page in the real app. Change `handlers` at any time to change later replies. */
export function openApp(
  path: string,
  over: Record<string, Handler> = {},
  history: RouterHistory = createMemoryHistory({ initialEntries: [path] }),
) {
  const handlers = { ...defaults(), ...over };
  const calls: { path: string; input: Input }[] = [];
  onTestFinished(() => {
    const asked = calls.map(({ path }) => path).filter((name) => STAFFING_REQUEST.test(name));
    expect(asked, 'staffing requests').toEqual([]);
  });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const name = url.pathname.slice('/api/trpc/'.length);
    // The header's extra-time alert reads on every signed-in page; keep it out of these counts.
    if (name === 'assessments.extraTime.requests') return wireReply(name, { data: [] });
    const raw = init?.body ?? url.searchParams.get('input');
    const input = (typeof raw === 'string' ? JSON.parse(raw) : {}) as Input;
    calls.push({ path: name, input });
    const handler = handlers[name];
    if (handler === undefined) throw new Error(`Unexpected request: ${name}`);
    const reply = await handler(input);
    if (!(reply instanceof Refused)) return wireReply(name, { data: reply });
    const { reason, status } = reply;
    const data = { code: 'CONFLICT', httpStatus: status, path: name, reason, requestId };
    return Response.json({ error: { code: -32009, message: PRIVATE, data } }, { status });
  });
  const router = createAppRouter(history);
  const view = render(<App router={router} />, { onCaughtError: () => undefined });
  return {
    ...view,
    router,
    handlers,
    /** What each request to this route sent. */
    sent: (name: string) => calls.filter((call) => call.path === name).map(({ input }) => input),
    /** Every request except the app's own session checks. */
    requests: () => calls.map(({ path }) => path).filter((name) => name !== 'auth.me'),
  };
}
type OpenApp = ReturnType<typeof openApp>;

/** Every way the API can refuse access, with and without a reason. */
export const refusals = [
  new Refused('', 401),
  new Refused('', 403),
  new Refused('wrong_role', 403),
  new Refused('wrong_site', 403),
];

/** Errors that don't mean access has ended. */
export const ordinaryErrors: [string, Handler][] = [
  ['a 400', () => new Refused('bad_request', 400)],
  ['a 500', () => new Refused('internal_error', 500)],
  ['a 503', () => new Refused('', 503)],
  [
    'a network error',
    () => {
      throw new TypeError('lost reply');
    },
  ],
];

/** The only thing ranking and search may say about staffing. */
export const STAFFING_NOTE =
  "Staffing status isn't shown here. The project's staffing page lists people whose application for this project is ready.";
export const STAFFING_LINK = "Open the project's staffing page";
export const staffingHref = (projectId: string) => `/projects/${projectId}/staffing`;

/** Everything the old staffing status, its project check and its controls could say. */
const OLD_STAFFING =
  /ready to (assign|invite)|offer consent|already (invited|assigned)|needs a test|needs renew|project is full|can't be staffed|can't be checked|checking staffing|check again|check them|check a project|accepted terms|only a check|blocked, so|they can be invited/i;

/**
 * The note shows once, as normal text, with a link only to `projectId`'s staffing page, or no
 * link if that's `null`. Nothing else here is about staffing.
 */
export function expectStaffingNote(projectId: string | null, root: HTMLElement = document.body) {
  const note = within(root).getByText(STAFFING_NOTE);
  expect(note).toBeVisible();
  expect(note.textContent).toBe(STAFFING_NOTE);
  expect(note.closest('li, [role=alert], [role=status], [role=tooltip], [aria-live]')).toBeNull();
  const links = [...root.querySelectorAll('a')]
    .map((link) => link.getAttribute('href'))
    .filter((href) => href?.includes('staffing'));
  expect(links).toEqual(projectId === null ? [] : [staffingHref(projectId)]);
  if (projectId !== null) {
    expect(within(root).getByRole('link', { name: STAFFING_LINK })).toBeVisible();
  }
  expect(within(root).queryByRole('group', { name: 'Staffing status' })).toBeNull();
  expect(root.textContent).not.toMatch(OLD_STAFFING);
  expect(
    within(root).queryByRole('button', { name: /assign|invite|check again|staff/i }),
  ).toBeNull();
}

/** The real cache for this sign-in. */
export const queryClient = ({ router }: Pick<OpenApp, 'router'>) =>
  router.options.context.session.getSnapshot().scope.queryClient;

/** Starts loading one kind of data again, as a reconnect would. It doesn't clear anything. */
export const startReload = (app: OpenApp, key: string) =>
  queryClient(app).invalidateQueries({ queryKey: ['talent', key] });
export const reload = (app: OpenApp, key: string) => act(() => startReload(app, key));

/** Nothing private is on the page or in the cache, and nothing loads again by itself. */
export async function expectNoAccess(app: OpenApp, hidden: readonly string[]) {
  expect(await screen.findByText("You don't have access to this")).toBeVisible();
  // The HTML includes hidden text and names for screen readers.
  for (const text of hidden) expect(document.body.outerHTML).not.toContain(text);
  expect(screen.queryByRole('dialog')).toBeNull();
  const client = queryClient(app);
  expect(client.getQueryCache().findAll({ queryKey: ['talent'] })).toEqual([]);
  const before = app.requests();
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await client.refetchQueries();
  });
  expect(app.requests()).toEqual(before);
}

export function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/* ---- Replies ---- */

export const terms: TermOptions = {
  skills: ['excel', 'financial modelling', 'treasury', 'valuation'],
  domains: ['banking', 'finance'],
};

export function matchRow(over: Partial<MatchRow> = {}): MatchRow {
  return {
    expertId: DANA,
    name: 'Dana Voss',
    position: 1,
    availability: { status: 'available', returnsOn: null, weeklyHours: null },
    score: 72.1,
    parts: [
      { key: 'skills', label: 'Skills', points: 26.7, maxPoints: 44.4 },
      { key: 'domains', label: 'Fields', points: 22.2, maxPoints: 22.2 },
      { key: 'experience', label: 'Experience', points: null, maxPoints: null },
      { key: 'past_scores', label: 'Past scores', points: 14.9, maxPoints: 22.2 },
      { key: 'past_projects', label: 'Past projects', points: 8.3, maxPoints: 11.1 },
    ],
    reasons: [
      {
        label: 'Valuation',
        detail: 'Valuation. Added by the expert, not checked by Aptura',
        weight: 26.7,
      },
      { label: 'Excel', detail: 'No matching skill', weight: 0 },
    ],
    checks: [{ key: 'hours', state: 'pass', label: '12 hours a week are free.' }],
    freeHours: 12,
    onboarded: true,
    ...over,
  };
}

export function matchPage(over: Partial<MatchPage> = {}): MatchPage {
  return {
    project: { id: PROJECT_A, name: 'Financial model evaluation' },
    rules: rulesView(),
    asOf: '2026-12-01T14:02:00.000000Z',
    matchVersion: 'match-v1',
    counts: { ranked: 18, needs_checking: 3, excluded: 7 },
    rows: [matchRow()],
    nextCursor: null,
    ...over,
  };
}

export function rulesView(over: Partial<RulesView> = {}): RulesView {
  return {
    projectId: PROJECT_A,
    source: 'saved',
    revision: 5,
    ignored: 0,
    items: [
      { id: ruleId(1), kind: 'skill', tag: 'financial modelling', importance: 'required' },
      { id: ruleId(2), kind: 'skill', tag: 'excel', importance: 'preferred' },
      { id: ruleId(3), kind: 'domain', tag: 'finance', importance: 'required' },
      { id: ruleId(4), kind: 'min_weekly_hours', value: 10 },
    ],
    ...over,
  };
}

/** What the staffing check would say about someone. Nothing may ever ask for it. */
function staffing(expertId: string, over: Record<string, unknown> = {}) {
  return {
    expertId,
    applicationId: '99999999-9999-4999-8999-999999999999',
    staffingUrl: `/projects/${PROJECT_A}/staffing`,
    status: 'can_invite',
    defaults: null,
    ...over,
  };
}

const consent = {
  consent: {
    id: 'consent-1',
    source: 'offer',
    expiresAt: '2026-12-20T00:00:00.000Z',
    terms: {
      rateMinor: 4000,
      currency: 'USD',
      rateUnit: 'hour',
      hoursPerWeek: 10,
      startsOn: '2026-12-14',
    },
  },
  headcount: { active: 3, target: 5 },
};

/** Every kind of answer the staffing check could give, plus errors and a late reply. */
export const staffingReplies: [string, Handler][] = [
  ...Object.entries<Record<string, unknown>>({
    can_assign_now: consent,
    can_invite: {},
    needs_consent: {},
    already_invited: { invitationId: 'i' },
    already_assigned: { assignmentId: 'a' },
    needs_test: { assessmentIds: ['t1', 't2'] },
    needs_renewal: { steps: ['identity', 'contract'] },
    not_eligible: { reason: 'no_ready_application' },
    something_new: {},
  }).map(([status, extra]): [string, Handler] => [
    status,
    () => [staffing(DANA, { status, ...extra })],
  ]),
  [
    'not_eligible (project_full)',
    () => [staffing(DANA, { status: 'not_eligible', reason: 'project_full', ...consent })],
  ],
  ['nobody', () => []],
  ['something that isn’t a list', () => ({ unexpected: true })],
  ['a refusal', () => new Refused('wrong_role', 403)],
  ...ordinaryErrors,
  [
    'a late reply',
    async () => {
      await new Promise((done) => setTimeout(done, 50));
      return [staffing(DANA)];
    },
  ],
];

export function opsProfile(skills: string[] = ['valuation'], domains: string[] = []) {
  const list = (values: string[]) =>
    values.map((value) => ({
      value,
      source: {
        origin: 'expert' as const,
        parseId: null,
        checkedAt: null,
        confidence: null,
        strength: 'claimed' as const,
        evidence: [],
      },
    }));
  return {
    expert: { id: DANA, name: 'Dana Voss', erased: false },
    // `SharedTag` can only be made on the server.
    profile: { values: { skills: list(skills), domains: list(domains) } },
  } as unknown as OpsProfile;
}
