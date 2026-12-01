import { createMemoryHistory, type RouterHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, requestId, wireReply } from '../../test/network';
import type {
  MatchPage,
  MatchRow,
  OpsProfile,
  RulesView,
  StaffingCheck,
  TermOptions,
} from './talent-types';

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

/** Opens a page in the real app. Change `handlers` at any time to change later replies. */
export function openApp(
  path: string,
  over: Record<string, Handler> = {},
  history: RouterHistory = createMemoryHistory({ initialEntries: [path] }),
) {
  const handlers = { ...defaults(), ...over };
  const calls: { path: string; input: Input }[] = [];
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const name = url.pathname.slice('/api/trpc/'.length);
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
  };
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

export function staffing(expertId: string, over: Record<string, unknown> = {}): StaffingCheck {
  return {
    expertId,
    applicationId: '99999999-9999-4999-8999-999999999999',
    staffingUrl: `/projects/${PROJECT_A}/staffing`,
    status: 'can_invite',
    defaults: null,
    ...over,
  } as StaffingCheck;
}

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
