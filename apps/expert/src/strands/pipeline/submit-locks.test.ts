// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it } from 'vitest';
import { HttpFailure } from '../../problems';
import {
  ATTACH_REFUSALS,
  beginCvAttach,
  beginSubmit,
  beginWithdraw,
  clearSubmitMarker,
  endCvAttach,
  endWithdraw,
  getCvAttach,
  getSubmitMarker,
  getWithdraw,
  isAlreadyApplied,
  isDefiniteRefusal,
  moveSubmitMarker,
  SAVE_REFUSALS,
  setSubmitMarker,
  settleCvAttach,
  SUBMIT_REFUSALS,
  WITHDRAW_STALE,
} from './submit-locks';

const me = 'account-1';
let cache: QueryClient;
beforeEach(() => {
  cache = new QueryClient();
});

function start(fileId: string) {
  const attempt = beginCvAttach(cache, me, fileId);
  if (attempt === null) throw new Error('This attach must be allowed to start');
  return { fileId, attempt };
}

/** Starts an attach of A and loses its answer. */
function loseA() {
  const a = start('A');
  endCvAttach(cache, me, a, 'uncertain');
  return a;
}

describe('the marker for one CV attach', () => {
  it('holds only the file ID and attempt IDs, for one account, from before it is sent', () => {
    const { attempt } = start('A');
    expect(getCvAttach(cache, me)).toEqual({
      fileId: 'A',
      attempts: [attempt],
      running: [attempt],
    });
    expect(getCvAttach(cache, 'account-2')).toBeUndefined();
  });

  it('stays after a lost answer, and allows only the same file, one attempt at a time', () => {
    loseA();
    expect(beginCvAttach(cache, me, 'B')).toBeNull();
    start('A');
    expect(beginCvAttach(cache, me, 'A')).toBeNull();
    expect(getCvAttach(cache, me)?.attempts).toHaveLength(2);
  });

  it('goes after the only attempt is not sent or definitely refused', () => {
    endCvAttach(cache, me, start('A'), 'refused');
    expect(getCvAttach(cache, me)).toBeUndefined();
  });

  it('keeps an earlier lost attempt when a later one is refused, however often', () => {
    const first = loseA();
    for (let count = 0; count < 2; count += 1) endCvAttach(cache, me, start('A'), 'refused');
    expect(getCvAttach(cache, me)).toEqual({
      fileId: 'A',
      attempts: [first.attempt],
      running: [],
    });
  });

  it('goes after a success for that file, and a late answer does not bring it back', () => {
    const first = loseA();
    endCvAttach(cache, me, start('A'), 'attached');
    expect(getCvAttach(cache, me)).toBeUndefined();
    endCvAttach(cache, me, first, 'uncertain');
    expect(getCvAttach(cache, me)).toBeUndefined();
  });

  it.each(['attached', 'refused', 'uncertain'] as const)(
    'ignores "%s" for another file, or from another account',
    (result) => {
      const a = loseA();
      const before = getCvAttach(cache, me);
      endCvAttach(cache, me, { fileId: 'B', attempt: a.attempt }, result);
      endCvAttach(cache, 'account-2', a, result);
      expect(getCvAttach(cache, me)).toBe(before);
    },
  );

  it('ignores a refusal for an attempt that it does not know', () => {
    loseA();
    const before = getCvAttach(cache, me);
    endCvAttach(cache, me, { fileId: 'A', attempt: 'unknown' }, 'refused');
    expect(getCvAttach(cache, me)).toBe(before);
  });

  it('is separate from the Submit marker, both ways', () => {
    loseA();
    setSubmitMarker(cache, me, 'application-1', { phase: 'sent', attempt: 'one' });
    clearSubmitMarker(cache, me, 'application-1');
    expect(getCvAttach(cache, me)?.fileId).toBe('A');
    setSubmitMarker(cache, me, 'application-1', { phase: 'sent', attempt: 'two' });
    endCvAttach(cache, me, start('A'), 'attached');
    expect(getSubmitMarker(cache, me, 'application-1')?.attempt).toBe('two');
  });
});

describe('a read of the current CV', () => {
  it('clears the marker only when it shows exactly that file', async () => {
    loseA();
    for (const other of [null, 'B']) {
      expect(await settleCvAttach(cache, me, async () => other)).toBe(false);
      expect(getCvAttach(cache, me)?.fileId).toBe('A');
    }
    expect(await settleCvAttach(cache, me, async () => 'A')).toBe(true);
    expect(getCvAttach(cache, me)).toBeUndefined();
  });

  it('does not even start while an attach is running', async () => {
    start('A');
    let reads = 0;
    const read = async () => {
      reads += 1;
      return 'A';
    };
    expect(await settleCvAttach(cache, me, read)).toBe(false);
    expect(reads).toBe(0);
    expect(getCvAttach(cache, me)?.fileId).toBe('A');
  });

  it.each(['uncertain', 'refused', undefined] as const)(
    'does not count if a retry starts during it and ends as %s',
    async (result) => {
      loseA();
      const read = async () => {
        const retry = start('A');
        if (result !== undefined) endCvAttach(cache, me, retry, result);
        return 'A';
      };
      expect(await settleCvAttach(cache, me, read)).toBe(false);
      expect(getCvAttach(cache, me)?.fileId).toBe('A');
    },
  );

  it('keeps the marker when it fails', async () => {
    loseA();
    await expect(
      settleCvAttach(cache, me, () => Promise.reject(new Error('lost'))),
    ).rejects.toThrow('lost');
    expect(getCvAttach(cache, me)?.fileId).toBe('A');
  });
});

describe('a late Submit answer', () => {
  it('changes only a marker that is still its own', () => {
    const late = { phase: 'settling', attempt: 'one' } as const;
    moveSubmitMarker(cache, me, 'application-1', late);
    expect(getSubmitMarker(cache, me, 'application-1')).toBeUndefined();
    setSubmitMarker(cache, me, 'application-1', { phase: 'sent', attempt: 'two' });
    moveSubmitMarker(cache, me, 'application-1', late);
    expect(getSubmitMarker(cache, me, 'application-1')?.attempt).toBe('two');
    moveSubmitMarker(cache, me, 'application-1', { phase: 'uncertain', attempt: 'two' });
    expect(getSubmitMarker(cache, me, 'application-1')?.phase).toBe('uncertain');
  });
});

describe('the reasons that prove a write did not commit', () => {
  const before = ['invalid_input', 'signed_out', 'wrong_role', 'wrong_site', 'rate_limited'];
  const lists = [
    ['Save', SAVE_REFUSALS, 'experts.saveMyDetails', [...before, 'account_blocked']],
    ['Attach', ATTACH_REFUSALS, 'experts.attachCv', before],
    [
      'Submit',
      SUBMIT_REFUSALS,
      'applications.submit',
      [
        ...before,
        'job_closed',
        'job_paused',
        'job_changed',
        'steps_unfinished',
        'details_changed',
        'stale_state',
        'account_blocked',
      ],
    ],
    [
      'A Withdraw that only needs a new read',
      WITHDRAW_STALE,
      'applications.withdraw',
      ['stale_state'],
    ],
  ] as const;
  const trpcBody = (path: string | undefined, reason: string, status: number) => ({
    error: {
      code: -32009,
      message: 'no',
      data: { code: 'CONFLICT', httpStatus: status, path, reason, requestId: 'req-1' },
    },
  });
  const read = (body: unknown, status: number) =>
    new HttpFailure(new Response(null, { status }), body);
  const trpc = (path: string | undefined, reason: string, status: number) =>
    read(trpcBody(path, reason, status), status);
  const flat = (reason: string, status: number) =>
    read({ error: { reason, message: 'no', requestId: 'req-1' } }, status);
  /** Its reason is still read, but it has both a result and an error. */
  const unclear = (path: string, reason: string, status: number) =>
    read({ ...trpcBody(path, reason, status), result: { data: null } }, status);

  it.each(lists)('%s has exactly the reasons that were checked', (_name, list, path, expected) => {
    expect(list.path).toBe(path);
    expect([...list.reasons]).toEqual(expected);
  });

  it.each(
    lists.flatMap(([name, list, path, reasons]) =>
      reasons.map((reason) => [name, reason, list, path] as const),
    ),
  )('%s %s counts only in a tRPC error for its own procedure', (_name, reason, list, path) => {
    expect(isDefiniteRefusal(trpc(path, reason, 409), list)).toBe(true);
    const uncertain = [
      flat(reason, 409),
      unclear(path, reason, 409),
      trpc(undefined, reason, 409),
      trpc('jobs.get', reason, 409),
      trpc(`${path}.other`, reason, 409),
      trpc(path, reason, 408),
      trpc(path, reason, 500),
      trpc(path, reason, 503),
    ];
    for (const failure of uncertain) {
      // The app reads the reason each time, so the reason alone is never what stops it.
      expect(failure.reason).toBe(reason);
      expect(isDefiniteRefusal(failure, list)).toBe(false);
    }
  });

  it('already_applied needs the same proof', () => {
    const [path, reason] = ['applications.submit', 'already_applied'];
    expect(isAlreadyApplied(trpc(path, reason, 409))).toBe(true);
    for (const failure of [
      flat(reason, 409),
      unclear(path, reason, 409),
      trpc(undefined, reason, 409),
      trpc('applications.start', reason, 409),
      trpc(path, reason, 408),
      trpc(path, reason, 503),
    ]) {
      expect(failure.reason).toBe(reason);
      expect(isAlreadyApplied(failure)).toBe(false);
    }
    // It is not a refusal, so it never unlocks anything.
    expect(isDefiniteRefusal(trpc(path, reason, 409), SUBMIT_REFUSALS)).toBe(false);
  });

  it.each(lists)('%s leaves out every reason the server sends flat', (_name, list, path) => {
    for (const [reason, status] of [
      ['bad_request', 400],
      ['invalid_request', 400],
      ['origin_not_allowed', 403],
      ['not_found', 404],
      ['request_too_large', 413],
      ['unsupported_body', 415],
      ['internal_error', 500],
      ['request_timeout', 409],
      ['try_again', 409],
      ['expert_erased', 409],
      ['something_new', 409],
    ] as const) {
      expect(isDefiniteRefusal(flat(reason, status), list)).toBe(false);
      expect(isDefiniteRefusal(trpc(path, reason, status), list)).toBe(false);
    }
    expect(isDefiniteRefusal(read(undefined, 403), list)).toBe(false);
    expect(isDefiniteRefusal(new Error('lost'), list)).toBe(false);
  });
});

describe('the marker for a Withdraw', () => {
  const app = 'application-1';
  function startWithdraw() {
    const attempt = beginWithdraw(cache, me, app);
    if (attempt === null) throw new Error('This Withdraw must be allowed to start');
    return attempt;
  }

  it('and Submit each stop the other from starting, for that application only', () => {
    startWithdraw();
    expect(beginSubmit(cache, me, app)).toBeNull();
    expect(getSubmitMarker(cache, me, app)).toBeUndefined();
    expect(beginSubmit(cache, me, 'application-2')).not.toBeNull();
    expect(beginWithdraw(cache, me, 'application-2')).toBeNull();
    expect(beginSubmit(cache, 'account-2', app)).not.toBeNull();
  });

  it('allows one Submit, even when it starts twice at once', () => {
    expect(beginSubmit(cache, me, app)).not.toBeNull();
    expect(beginSubmit(cache, me, app)).toBeNull();
  });

  it('allows one Withdraw at a time, and each new try is kept too', () => {
    const first = startWithdraw();
    expect(beginWithdraw(cache, me, app)).toBeNull();
    endWithdraw(cache, me, app, first, 'uncertain');
    const second = startWithdraw();
    expect(getWithdraw(cache, me, app)).toEqual({
      attempts: [first, second],
      running: [second],
      worked: false,
    });
  });

  it('removes only an attempt that was never sent', () => {
    const first = startWithdraw();
    endWithdraw(cache, me, app, first, 'uncertain');
    endWithdraw(cache, me, app, startWithdraw(), 'not_sent');
    endWithdraw(cache, me, app, 'unknown', 'not_sent');
    expect(getWithdraw(cache, me, app)?.attempts).toEqual([first]);
    expect(beginSubmit(cache, me, app)).toBeNull();
  });

  it('goes if the only attempt was never sent', () => {
    endWithdraw(cache, me, app, startWithdraw(), 'not_sent');
    expect(getWithdraw(cache, me, app)).toBeUndefined();
    expect(beginSubmit(cache, me, app)).not.toBeNull();
  });

  it('stays after a success, and through every change to the Submit and CV markers', () => {
    endWithdraw(cache, me, app, startWithdraw(), 'worked');
    clearSubmitMarker(cache, me, app);
    endCvAttach(cache, me, start('A'), 'attached');
    expect(getWithdraw(cache, me, app)).toMatchObject({ running: [], worked: true });
    expect(beginSubmit(cache, me, app)).toBeNull();
  });
});
