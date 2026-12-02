// @vitest-environment jsdom
/*
 * A page link is the only way a waiting request can reach its page. It must be cut while a refusal,
 * or the end of the sign-in, is still being handled, before React draws anything. The checks read
 * it in a listener, which runs at that moment.
 */
import { act, cleanup, render } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpFailure } from '../../problems';
import { sendGuarded, type Guard } from './delivery-api';
import { usePageLink, type PageLink } from './page-link';
import { gateFor } from './refusal-gate';

afterEach(() => cleanup());

function refusal(status = 403) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code: 'FORBIDDEN', httpStatus: status } },
    }),
  });
}

function setUp() {
  const ended = new AbortController();
  const gate = gateFor({ gone: ended.signal } as never, 'account-1', 'page');
  const guard: Guard = { gate, refuse: gate.refuse };
  const seen: { link?: PageLink<string> } = {};
  function Page({ value }: { value: string }) {
    seen.link = usePageLink(guard, value);
    return null;
  }
  const draw = (mode: 'visible' | 'hidden', value = 'private') => (
    <Activity mode={mode}>
      <Page value={value} />
    </Activity>
  );
  const view = render(draw('visible'));
  const link = seen.link!;
  expect(link.current).toBe('private');
  return { ended, gate, guard, link, draw, view };
}

describe('a page link', () => {
  it.each([401, 403, 404])('is cut inside a %i, and stays cut while refused', (status) => {
    const { gate, link, draw, view } = setUp();
    const inside: unknown[] = [];
    gate.subscribe(() => inside.push(link.current));
    gate.refuse(refusal(status));
    expect(inside).toEqual([null]);
    view.rerender(draw('visible', 'drawn again'));
    expect(link.current).toBeNull();
    view.rerender(draw('hidden'));
    view.rerender(draw('visible'));
    expect(link.current).toBeNull();
  });

  it('is cut inside the end of the sign-in, and stays cut', () => {
    const { ended, link, draw, view } = setUp();
    const inside: unknown[] = [];
    ended.signal.addEventListener('abort', () => inside.push(link.current));
    ended.abort();
    expect(inside).toEqual([null]);
    view.rerender(draw('visible', 'drawn again'));
    expect(link.current).toBeNull();
  });

  it('is cut while the page is hidden, works again when shown, and is cut when left', () => {
    const { link, draw, view } = setUp();
    view.rerender(draw('hidden'));
    expect(link.current).toBeNull();
    view.rerender(draw('visible', 'shown again'));
    expect(link.current).toBe('shown again');
    view.unmount();
    expect(link.current).toBeNull();
  });
});

describe('a guarded request that is never answered', () => {
  it.each(['a refusal', 'the end of the sign-in'])(
    'stops the caller waiting at %s, without cancelling the request',
    async (how) => {
      const { ended, gate, guard } = setUp();
      let signal: AbortSignal | undefined;
      const sent = sendGuarded(guard, (options) => {
        signal = options.signal;
        return new Promise<never>(() => undefined);
      });
      act(() => {
        if (how === 'a refusal') gate.refuse(refusal());
        else ended.abort();
      });
      expect(await sent).toEqual({ status: 'stale' });
      expect(signal!.aborted).toBe(false);
    },
  );

  it('is not sent at all while the gate is refused', async () => {
    const { gate, guard } = setUp();
    act(() => void gate.refuse(refusal()));
    let sends = 0;
    const sent = sendGuarded(guard, async () => (sends += 1));
    expect(await sent).toEqual({ status: 'stale' });
    expect(sends).toBe(0);
  });
});
