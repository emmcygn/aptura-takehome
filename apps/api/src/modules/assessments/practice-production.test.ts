import type { Env } from '@aptura/config';
import { newId, type Db } from '@aptura/db';
import type { Ports } from '@aptura/ports';
import { expect, it, vi } from 'vitest';
import type { Context } from '../../context.js';
import { createSeams } from '../../seams.js';
import { silentLogger } from '../../testing/logger.js';
import { getPracticePage, startPractice, updatePractice } from './practice.js';
import { assessmentsRouter } from './router.js';

const expertId = newId();
const attemptId = newId();
const target = { kind: 'application_step', applicationStepId: newId() } as const;
const environments = ['development', 'test', 'production'] as const;

/** Its database and ports have no methods, so using either one would be a different error. */
function contextIn(environment: (typeof environments)[number]): Context {
  const env = { NODE_ENV: environment, EXPERT_APP_URL: 'https://expert.example.test' } as Env;
  const db = {} as Db;
  const ports = {} as Ports;
  return {
    db,
    env,
    ports,
    log: silentLogger,
    seams: createSeams({ db, env, ports }),
    user: { id: expertId, role: 'expert' },
    requestId: 'request-test',
    site: 'expert',
    wrongSite: false,
    http: { ip: '127.0.0.1', userAgent: null, token: null, setToken: vi.fn() },
  };
}

it.each(environments)(
  'refuses all four practice routes in %s before parsing input or using the database',
  async (environment) => {
    const caller = assessmentsRouter.createCaller(contextIn(environment));
    const refused = { code: 'NOT_FOUND', message: 'The practice quiz is unavailable.' };
    await expect(caller.startPage(undefined as never)).rejects.toMatchObject(refused);
    await expect(caller.start(undefined as never)).rejects.toMatchObject(refused);
    await expect(caller.saveAnswers(undefined as never)).rejects.toMatchObject(refused);
    await expect(caller.submit(undefined as never)).rejects.toMatchObject(refused);

    // The inputs the old page sends are refused in the same way.
    const command = { attemptId, revision: 0 };
    await expect(caller.startPage(target)).rejects.toMatchObject(refused);
    await expect(caller.start(target)).rejects.toMatchObject(refused);
    await expect(caller.saveAnswers({ ...command, answers: { q1: 1 } })).rejects.toMatchObject(
      refused,
    );
    await expect(caller.submit(command)).rejects.toMatchObject(refused);
  },
);

it('guards each direct practice service in production before using the database', async () => {
  const deps = contextIn('production');
  const unavailable = { code: 'NOT_FOUND' };
  await expect(getPracticePage(deps, expertId, target)).rejects.toMatchObject(unavailable);
  await expect(startPractice(deps, expertId, target)).rejects.toMatchObject(unavailable);
  await expect(
    updatePractice(deps, expertId, attemptId, { kind: 'save', revision: 0, answers: {} }),
  ).rejects.toMatchObject(unavailable);
  await expect(
    updatePractice(deps, expertId, attemptId, { kind: 'submit', revision: 0 }),
  ).rejects.toMatchObject(unavailable);
});

it.each(environments)('links only assessment steps to a page in %s', async (environment) => {
  const { seams } = contextIn(environment);
  expect(seams.stepRunners.has('project_test')).toBe(false);
  const runner = seams.stepRunners.get('assessment');
  const { applicationStepId } = target;
  expect(await runner?.start({ applicationStepId, expertId })).toEqual({
    url: `https://expert.example.test/assessments/start/step/${applicationStepId}`,
  });
  await expect(runner?.start({ applicationStepId: '../ops', expertId })).rejects.toMatchObject({
    reason: 'step_not_found',
  });
});
