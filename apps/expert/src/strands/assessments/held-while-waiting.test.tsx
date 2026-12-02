// @vitest-environment jsdom
/*
 * A request can go unanswered for a long time. These tests leave one unanswered, close the page
 * (left, refused, or the sign-in ended), run the garbage collector, and check that nothing private
 * from the page is still in memory. The test keeps hold of the unanswered request itself, so
 * whatever is waiting for it stays too. If that held the page's data, the data would stay as well.
 * The first test proves that this would be seen.
 *
 * It covers what the page code can reach. It says nothing about what a browser, React while a page
 * is still mounted, or the shared request code keeps: the requests here are fakes.
 */
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import { beginHandIn } from './hand-in';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import { SaveQueue, type Progress, type SaveReply } from './save-queue';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  content,
  currentScope,
  mineAttempt,
  minePage,
  navigation,
  resetKit,
  resultView,
  rpc,
  STEP,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;

const delivery = rpc.assessments.delivery;
const ACCOUNT = 'account-1';
const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/** The only thing the test keeps: weak links to private objects, with a name for each. */
let marks: Array<[name: string, ref: WeakRef<object>]>;
/** Unanswered requests. Keeping these keeps whatever is waiting for them. */
let unanswered: Array<{ promise: Promise<unknown>; resolve: (value: unknown) => void }>;

function mark<T extends object>(name: string, value: T): T {
  marks.push([name, new WeakRef(value)]);
  return value;
}
function never() {
  let resolve: (value: unknown) => void = () => undefined;
  const promise = new Promise((yes) => (resolve = yes));
  unanswered.push({ promise, resolve });
  return promise;
}
/** The names of what is still in memory, after giving everything a fair chance to go. */
async function stillHeld() {
  let left: string[] = [];
  for (let round = 0; round < 15; round += 1) {
    await pause();
    collect();
    left = marks.filter(([, ref]) => ref.deref() !== undefined).map(([name]) => name);
    if (left.length === 0) break;
  }
  return left;
}

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}

/** New objects each time, so nothing but the page can be holding them. */
function attempt(over: Parameters<typeof attemptView>[0] = {}) {
  const view = structuredClone({
    ...attemptView({ revision: 7, answers: { q1: choices('b') }, ...over }),
    content,
  });
  mark('view', view);
  mark('questions', view.content);
  mark('saved answer', view.progress.answers['q1']!);
  return view;
}
function result(over: Record<string, unknown> = {}, progress = {}) {
  const view = structuredClone(
    resultView({ ...over }, { answers: { q1: choices('b') }, ...progress }),
  );
  mark('result', view);
  mark('questions', view.content);
  mark('saved answer', view.attempt.answers['q1']!);
  return view;
}

let root: Root;
let box: HTMLElement;
let before: boolean | undefined;

beforeEach(() => {
  resetKit();
  marks = [];
  unanswered = [];
  before = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  box = document.createElement('div');
  document.body.append(box);
  root = createRoot(box);
});
afterEach(async () => {
  root.unmount();
  await pause();
  box.remove();
  environment.IS_REACT_ACT_ENVIRONMENT = before;
});

const button = (name: string) => {
  const found = [...box.querySelectorAll('button')].find((each) => each.textContent === name);
  if (!found) throw new Error(`No button: ${name}`);
  return found;
};
const shows = (text: string) => vi.waitFor(() => expect(box.textContent).toContain(text));

async function show(page: ReactElement, text: string) {
  root.render(<QueryClientProvider client={new QueryClient()}>{page}</QueryClientProvider>);
  await shows(text);
  await pause(20);
}

type Case = {
  name: string;
  gateKey: string;
  /** Opens the page and leaves exactly one request unanswered. */
  open: () => Promise<void>;
  /** Leaving keeps unsaved answers on purpose, so it is not checked for those. */
  keepsWhenLeft?: boolean;
};

const ATTEMPT_KEY = attemptGateKey(ATTEMPT);
const START_KEY = `start:${JSON.stringify({ kind: 'application_step', applicationStepId: STEP })}`;
const FAR = '2036-12-01T10:00:00.000Z';

const cases: Case[] = [
  {
    name: "Review's Submit",
    gateKey: ATTEMPT_KEY,
    async open() {
      delivery.getAttempt.mutate.mockImplementation(async () => attempt());
      delivery.submit.mutate.mockImplementation(never);
      await show(<ReviewPage params={{ attemptId: ATTEMPT }} />, 'Pick one colour');
      button('Submit revision 7').click();
      await pause();
      [...document.querySelectorAll('button')]
        .find((each) => each.textContent === 'Hand in')
        ?.click();
    },
  },
  {
    name: "Review's check after a final error",
    gateKey: ATTEMPT_KEY,
    async open() {
      // Another Submit may have worked, so the attempt is asked about.
      beginHandIn(currentScope() as never, ACCOUNT, ATTEMPT);
      delivery.getAttempt.mutate.mockImplementation(async () => attempt());
      delivery.submit.mutate.mockImplementation(() =>
        Promise.reject(mark('Submit error', failure(400, 'BAD_REQUEST', 'bad_request'))),
      );
      delivery.getResult.mutate.mockImplementation(never);
      await show(<ReviewPage params={{ attemptId: ATTEMPT }} />, 'Pick one colour');
      button('Submit revision 7').click();
      await pause();
      [...document.querySelectorAll('button')]
        .find((each) => each.textContent === 'Hand in')
        ?.click();
    },
  },
  {
    name: "Review's check after the cutoff",
    gateKey: ATTEMPT_KEY,
    async open() {
      delivery.getAttempt.mutate.mockImplementation(async () =>
        attempt({
          serverNow: '2026-12-01T10:00:10.000Z',
          dueAt: '2026-12-01T10:00:00.000Z',
          cutoffAt: '2026-12-01T10:00:05.000Z',
        }),
      );
      delivery.getResult.mutate.mockImplementation(never);
      await show(<ReviewPage params={{ attemptId: ATTEMPT }} />, 'Pick one colour');
    },
  },
  {
    name: "the attempt page's refresh",
    gateKey: ATTEMPT_KEY,
    async open() {
      delivery.getAttempt.mutate.mockImplementationOnce(async () =>
        attempt({ dueAt: FAR, cutoffAt: FAR }),
      );
      await show(<AttemptPage params={{ attemptId: ATTEMPT }} />, 'Pick one colour');
      delivery.getAttempt.mutate.mockImplementation(never);
      window.dispatchEvent(new Event('focus'));
    },
    // The queue keeps its attempt, because the person can come back to it.
    keepsWhenLeft: true,
  },
  {
    name: "the attempt page's save, with Review waiting for it",
    gateKey: ATTEMPT_KEY,
    async open() {
      delivery.getAttempt.mutate.mockImplementation(async () => attempt());
      delivery.saveAnswers.mutate.mockImplementation((input: unknown) => {
        const { changes } = input as { changes: Record<string, object> };
        mark('sent changes', changes);
        mark('typed answer', changes['q1']!);
        return never();
      });
      await show(<AttemptPage params={{ attemptId: ATTEMPT }} />, 'Pick one colour');
      const red = [...box.querySelectorAll<HTMLElement>('[role="radio"], input[type="radio"]')][0];
      red!.click();
      await pause(20);
      button('Review answers').click();
    },
    keepsWhenLeft: true,
  },
  {
    name: "Result's check",
    gateKey: ATTEMPT_KEY,
    async open() {
      delivery.getResult.mutate.mockImplementationOnce(async () => result({ next: 'system' }));
      await show(<ResultPage params={{ attemptId: ATTEMPT }} />, 'Waiting for your result');
      delivery.getResult.mutate.mockImplementation(never);
      // It checks by itself every 2 seconds.
      await vi.waitFor(() => expect(unanswered).toHaveLength(1), { timeout: 3_000 });
    },
  },
  {
    name: "Start's request",
    gateKey: START_KEY,
    async open() {
      delivery.getStart.mutate.mockImplementation(async () =>
        mark('Start view', {
          state: { status: 'ready' },
          serverNow: '2026-12-01T10:00:00.000Z',
          latestAttemptId: null,
          applicationId: null,
          assessment: mark('Start assessment', {
            id: ATTEMPT,
            title: 'Protocol quiz',
            kind: 'quiz',
            instructions: 'Private instructions',
            itemCount: 2,
            rules: {
              timeLimitSeconds: null,
              passScore: 60,
              maxAttempts: null,
              retakeCooldownHours: 0,
              resultValidDays: null,
            },
            timeLimitWithExtraSeconds: null,
            attemptsLeft: null,
            currentPass: null,
            extraTime: { status: 'none', percent: null },
          }),
        }),
      );
      delivery.start.mutate.mockImplementation(never);
      await show(<StartStep params={{ applicationStepId: STEP }} />, 'Private instructions');
      button('Start quiz').click();
    },
  },
  {
    name: "My assessments' refresh",
    gateKey: 'mine',
    async open() {
      delivery.listMine.query.mockImplementationOnce(async () =>
        mark('page', minePage({ attempts: [mark('row', mineAttempt(ATTEMPT, 'Protocol quiz'))] })),
      );
      await show(<Assessments />, 'Protocol quiz');
      delivery.listMine.query.mockImplementation(never);
      button('Refresh').click();
    },
  },
];

const endings = ['left', 'refused, then left', 'left, then refused', 'sign-in ended'] as const;

async function end(how: (typeof endings)[number], gateKey: string) {
  const scope = currentScope();
  const refuse = () => {
    const gate = gateFor(scope as never, ACCOUNT, gateKey);
    expect(gate.refuse(failure(403, 'FORBIDDEN', 'wrong_site'))).toBe(true);
  };
  if (how === 'refused, then left') refuse();
  if (how === 'sign-in ended') scope.ended.abort();
  root.unmount();
  if (how === 'left, then refused') refuse();
  await pause(20);
}

/** The fakes remember what they returned and were given. The pages' own memory is what matters. */
function forgetCalls() {
  for (const group of Object.values(delivery)) {
    for (const call of Object.values(group)) call.mockClear();
  }
}

/**
 * Built in a function of its own. On Node 22, a suspended async test can keep values it made
 * before `await` (here, the reply) until it ends, so they would look held by the page.
 */
function answerLate() {
  unanswered[0]!.resolve(
    mark('late reply', {
      ...result({}, { state: 'waiting' }),
      outcome: 'submitted',
      progress: attempt().progress,
    }),
  );
  unanswered = [];
}

describe('while a request goes unanswered', () => {
  it('this way of checking sees an object that a waiting function holds', async () => {
    const hold = async (value: object) => {
      await never();
      return value;
    };
    void hold(mark('held', {}));
    expect(await stillHeld()).toEqual(['held']);
    unanswered[0]!.resolve(null);
    expect(await stillHeld()).toEqual([]);
  });

  describe.each(cases)('$name', ({ open, gateKey, keepsWhenLeft }) => {
    it.each(endings.filter((how) => !(keepsWhenLeft && how === 'left')))(
      'holds nothing private: %s',
      async (how) => {
        await open();
        await vi.waitFor(() => expect(unanswered).toHaveLength(1));
        await pause(20);
        expect(marks.length).toBeGreaterThan(0);
        await end(how, gateKey);
        forgetCalls();
        expect(await stillHeld()).toEqual([]);
        expect(unanswered).toHaveLength(1);

        // Its answer comes at last. Nothing hears it, and nothing is kept from it.
        navigation.go.mockClear();
        answerLate();
        expect(await stillHeld()).toEqual([]);
        expect(navigation.go).not.toHaveBeenCalled();
        expect(box.textContent).toBe('');
        expect(peekQueue(currentScope() as never, ACCOUNT, ATTEMPT)).toBeUndefined();
      },
    );
  });
});

describe('a save queue whose save goes unanswered', () => {
  type Answer = { type: 'choices'; optionIds: string[] };
  it.each(['wiped', 'discarded'] as const)('holds no answers once it is %s', async (how) => {
    const queue = new SaveQueue<Answer>({
      initial: { revision: 1, savedAt: null, answers: { q1: mark('first', choices('a')) } },
      newId: () => crypto.randomUUID(),
      send: (request) => {
        mark('request', request);
        return never() as Promise<SaveReply<Answer, Progress<Answer>>>;
      },
    });
    queue.edit('q1', mark('sent', choices('b')));
    queue.saveSoon();
    queue.edit('q1', mark('newer', choices('c')));
    expect(unanswered).toHaveLength(1);
    if (how === 'wiped') queue.wipe();
    else queue.discard();
    expect(await stillHeld()).toEqual([]);
    expect(queue.getSnapshot()).toMatchObject({ stopped: true, answers: {}, saving: false });
  });
});
