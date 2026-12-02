import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';

/** Shared fakes for the assessment page tests. Nothing here talks to a server. */
export const rpc = {
  assessments: {
    delivery: {
      getStart: { mutate: vi.fn() },
      start: { mutate: vi.fn() },
      getAttempt: { mutate: vi.fn() },
      saveAnswers: { mutate: vi.fn() },
      submit: { mutate: vi.fn() },
      getResult: { mutate: vi.fn() },
      listMine: { query: vi.fn() },
    },
    extraTime: { request: { mutate: vi.fn() } },
  },
};

export const navigation = { go: vi.fn(), block: vi.fn() };

/** A new sign-in: its own scope, which ends when `gone` aborts, as in the real shell. */
function makeScope() {
  const ended = new AbortController();
  return {
    ended,
    rpc,
    gone: ended.signal,
    forWrite: () => rpc,
    query: (key: readonly unknown[], read: (client: typeof rpc, signal: AbortSignal) => unknown) =>
      queryOptions({ queryKey: key, queryFn: ({ signal }) => read(rpc, signal) }),
  };
}

let scope = makeScope();

/** The sign-in the pages under test are using now. */
export const currentScope = () => scope;

export const routerMock = () => ({
  usePrivateApi: () => scope,
  usePrivateAccountId: () => 'account-1',
});
export const reactRouterMock = () => ({
  useNavigate: () => navigation.go,
  useBlocker: navigation.block,
});

export function resetKit() {
  // The last test's sign-in ends. Anything it still held is emptied.
  scope.ended.abort();
  scope = makeScope();
  for (const group of Object.values(rpc.assessments.delivery)) {
    for (const call of Object.values(group)) call.mockReset();
  }
  rpc.assessments.extraTime.request.mutate.mockReset();
  navigation.go.mockReset();
  navigation.block.mockReset();
}

export function renderPage(page: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

export const ATTEMPT = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
export const STEP = '01936f3e-7b1a-7c3d-8e4f-0123456789ac';

export type Answers = Record<string, { type: 'choices'; optionIds: string[] }>;

export function progress(
  over: Partial<{
    state: string;
    endReason: string | null;
    revision: number;
    savedAt: string | null;
    answers: Answers;
    serverNow: string;
    dueAt: string | null;
    cutoffAt: string | null;
  }> = {},
) {
  return {
    attemptId: ATTEMPT,
    state: 'open',
    endReason: null,
    revision: 0,
    savedAt: null,
    answers: {},
    serverNow: '2026-12-01T10:00:00.000Z',
    dueAt: null,
    cutoffAt: null,
    ...over,
  };
}

export const content = {
  instructions: 'Read each question.',
  scenario: null,
  criteria: [],
  items: [
    {
      id: 'q1',
      type: 'single',
      prompt: 'Pick one colour',
      options: [
        { id: 'a', text: 'Red' },
        { id: 'b', text: 'Blue' },
      ],
    },
    {
      id: 'q2',
      type: 'multiple',
      prompt: 'Pick the fruit',
      options: [
        { id: 'c', text: 'Apple' },
        { id: 'd', text: 'Rock' },
        { id: 'e', text: 'Pear' },
      ],
    },
  ],
};

export function attemptView(over: Parameters<typeof progress>[0] = {}) {
  return {
    progress: progress(over),
    title: 'Protocol quiz',
    kind: 'quiz',
    content,
    versionRules: {
      passScore: 60,
      maxAttempts: 2,
      retakeCooldownHours: 0,
      timeLimitSeconds: null,
      resultValidDays: 365,
    },
  };
}

/** One page of `listMine`. */
export const minePage = (over: Record<string, unknown> = {}) => ({
  steps: [],
  attempts: [],
  nextCursor: null,
  ...over,
});

export const mineStep = (id: string, title = `Step ${id}`) => ({
  applicationStepId: id,
  title,
  kind: 'quiz',
  jobTitle: 'Reviewer',
  stepState: 'available',
  startPath: `/assessments/start/step/${id}`,
});

export const mineAttempt = (id: string, title = `Attempt ${id}`) => ({
  attemptId: id,
  title,
  kind: 'quiz',
  state: 'passed',
  startedAt: '2026-11-01T10:00:00.000Z',
  endedAt: '2026-11-01T10:10:00.000Z',
});

export const choices = (...optionIds: string[]) => ({ type: 'choices' as const, optionIds });

export function resultView(over: Record<string, unknown> = {}, attempt = {}) {
  return {
    attempt: progress({ state: 'waiting', endReason: 'handed_in', revision: 3, ...attempt }),
    title: 'Protocol quiz',
    kind: 'quiz',
    content,
    passed: null,
    marks: null,
    feedback: null,
    application: null,
    next: 'ops',
    startPath: null,
    retryAt: null,
    heldForReview: false,
    ...over,
  };
}
