import { expect, it } from 'vitest';
import type { Context } from '../context.js';
import { appRouter } from '../router.js';
import { canonicalTag, isKnownTerm, TERMS } from './taxonomy/index.js';
import { termOptions } from './term-options.js';

/** These routes read a fixed list, so they need no database. */
function caller(role: 'expert' | 'ops' | null, site: 'expert' | 'ops') {
  const user = role === null ? null : { id: '00000000-0000-4000-8000-000000000001', role };
  return appRouter.createCaller({ user, site, wrongSite: false } as unknown as Context);
}

it('lists every skill and field once, by its standard name, and no credentials', () => {
  for (const [kind, names] of [
    ['skill', termOptions.skills],
    ['domain', termOptions.domains],
  ] as const) {
    expect(names).toEqual(
      TERMS.filter((term) => term.kind === kind)
        .map(({ label }) => label)
        .sort(),
    );
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(isKnownTerm(name, kind) && canonicalTag(name, kind) === name, name).toBe(true);
    }
  }
});

it('gives each role the list from its own route only', async () => {
  expect(await caller('expert', 'expert').profiles.listTerms()).toEqual(termOptions);
  expect(await caller('ops', 'ops').matching.listTerms()).toEqual(termOptions);

  const refused = async (call: Promise<unknown>) =>
    call.then(
      () => 'allowed',
      (error: { code?: string }) => error.code,
    );
  expect(await refused(caller('ops', 'ops').profiles.listTerms())).toBe('FORBIDDEN');
  expect(await refused(caller('expert', 'expert').matching.listTerms())).toBe('FORBIDDEN');
  expect(await refused(caller(null, 'expert').profiles.listTerms())).toBe('UNAUTHORIZED');
  expect(await refused(caller(null, 'ops').matching.listTerms())).toBe('UNAUTHORIZED');
});
