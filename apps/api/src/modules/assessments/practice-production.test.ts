import type { Env } from '@aptura/config';
import { newId, type Db, type Tx } from '@aptura/db';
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

function productionContext(): Context {
  const env = { NODE_ENV: 'production' } as Env;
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

it('rejects all four practice procedures before parsing input in production', async () => {
  const caller = assessmentsRouter.createCaller(productionContext());
  await expect(caller.startPage(undefined as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(caller.start(undefined as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(caller.saveAnswers(undefined as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(caller.submit(undefined as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('guards each direct practice service in production before using the database', async () => {
  const deps = productionContext();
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

it('omits both assessment step runners and skips practice cutoff in production', async () => {
  const { seams } = productionContext();
  expect(seams.stepRunners.has('assessment')).toBe(false);
  expect(seams.stepRunners.has('project_test')).toBe(false);
  await expect(
    seams.attemptCutoff.closeIfDue({} as Tx, { attemptId, expertId, asOf: new Date() }),
  ).resolves.toBeUndefined();
});
