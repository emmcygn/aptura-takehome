import { users, type Db } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { isRemoved, type ClaimField } from '../../talent/shared.js';
import { changeTerm, readMyTerms } from './picker.js';

const skills = (...tags: string[]) => tags.map((tag) => ({ field: 'skills' as const, tag }));
const fields = (...tags: string[]) => tags.map((tag) => ({ field: 'domains' as const, tag }));

/**
 * What ten of the seed's made-up experts add to their own profiles in a local
 * reset. It's a fixed, reviewed list, not a copy of their core tags. A test
 * compares the accounts with the seed, so no seed code gets into the worker.
 *
 * Ines doesn't add `financial modelling`, so the browser test can.
 */
export const DEMO_TERMS: readonly {
  email: string;
  terms: readonly { field: ClaimField; tag: string }[];
}[] = [
  {
    email: 'amara.okafor@example.com',
    terms: [...skills('clinical trials', 'pharmacology'), ...fields('healthcare')],
  },
  {
    email: 'benedikt.larsen@example.com',
    terms: [...skills('financial modelling', 'valuation', 'excel'), ...fields('finance')],
  },
  {
    email: 'chiara.romano@example.com',
    terms: [...skills('biostatistics', 'clinical trials'), ...fields('healthcare')],
  },
  {
    email: 'dev.malhotra@example.com',
    terms: [...skills('credit risk', 'financial modelling'), ...fields('finance', 'banking')],
  },
  {
    email: 'elena.petrova@example.com',
    terms: [...skills('medical writing', 'protocol review'), ...fields('healthcare')],
  },
  {
    email: 'grace.nakamura@example.com',
    terms: [...skills('financial modelling', 'valuation', 'm&a'), ...fields('finance')],
  },
  {
    email: 'hugo.almeida@example.com',
    terms: [...skills('clinical trials', 'site monitoring'), ...fields('healthcare', 'oncology')],
  },
  {
    email: 'ines.castillo@example.com',
    terms: [...skills('contract review', 'due diligence'), ...fields('legal', 'finance')],
  },
  {
    email: 'jonas.weber@example.com',
    terms: [...skills('clinical trials', 'protocol review'), ...fields('healthcare', 'oncology')],
  },
  {
    email: 'keiko.tanaka@example.com',
    terms: [...skills('financial modelling', 'derivatives'), ...fields('finance')],
  },
];

/**
 * Adds the demo terms with the picker's own function, one transaction each.
 * Every account is checked before anything changes, and errors number the
 * experts instead of naming them.
 *
 * It only adds terms to profiles nobody has changed. On any other profile,
 * terms that are still there or were removed stay as they are. If one is
 * missing, we can't tell why, so nothing changes for anyone and this fails.
 * Resetting the local data fixes that.
 */
export async function addDemoTerms(db: Db): Promise<void> {
  const unclear: string[] = [];
  const untouched: {
    id: string;
    changes: { field: ClaimField; tag: string; shown: 'none' | 'unknown' }[];
  }[] = [];
  for (const [index, { email, terms }] of DEMO_TERMS.entries()) {
    const expert = `expert ${index + 1}`;
    const [user] = await db
      .select({ id: users.id, role: users.role, status: users.status })
      .from(users)
      .where(eq(users.email, email));
    if (user?.role !== 'expert' || user.status !== 'active') {
      throw new Error(`Demo ${expert} is missing or not active`);
    }
    const { profile, removed } = await readMyTerms({ db }, user.id);
    if (profile.revision === 0) {
      const changes = terms.map(({ field, tag }) => {
        const isSeeded = profile.values[field].some(({ value }) => value === tag);
        return { field, tag, shown: isSeeded ? ('unknown' as const) : ('none' as const) };
      });
      untouched.push({ id: user.id, changes });
      continue;
    }
    for (const { field, tag } of terms) {
      const isClear = [...profile.values[field], ...removed[field]].some(
        (term) => term.value === tag && (term.source.origin === 'expert' || isRemoved(term)),
      );
      if (!isClear) unclear.push(`${expert} ${field} ${tag}`);
    }
  }
  if (unclear.length > 0) {
    throw new Error(
      `Demo terms are unclear: ${unclear.join(', ')}. Nothing was changed. Reset the local data.`,
    );
  }
  for (const { id, changes } of untouched) {
    for (const [expectedRevision, change] of changes.entries()) {
      await changeTerm({ db }, id, { ...change, decision: 'add', expectedRevision });
    }
  }
}
