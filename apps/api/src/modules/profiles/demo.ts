import { users, type Db } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { isRemoved, type ClaimField } from '../../talent/shared.js';
import { changeTerm, readMyTerms } from './picker.js';

const skills = (...tags: string[]) => tags.map((tag) => ({ field: 'skills' as const, tag }));
const fields = (...tags: string[]) => tags.map((tag) => ({ field: 'domains' as const, tag }));

/**
 * What fifty-three of the seed's made-up experts add to their own profiles in a local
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
  {
    email: 'liora.venn@example.com',
    terms: [...skills('clinical trials', 'protocol review'), ...fields('healthcare', 'oncology')],
  },
  {
    email: 'niko.arlen@example.com',
    terms: [...skills('clinical research', 'protocol review'), ...fields('healthcare')],
  },
  {
    email: 'tamsin.vale@example.com',
    terms: [...skills('clinical trials', 'protocol review'), ...fields('healthcare', 'oncology')],
  },
  {
    email: 'rowan.mire@example.com',
    terms: [...skills('clinical trial management', 'site monitoring'), ...fields('healthcare')],
  },
  {
    email: 'esme.calder@example.com',
    terms: [...skills('biostatistics', 'survival analysis'), ...fields('healthcare', 'cardiology')],
  },
  {
    email: 'dario.quin@example.com',
    terms: [...skills('clinical trials', 'site monitoring'), ...fields('healthcare')],
  },
  {
    email: 'selah.north@example.com',
    terms: [...skills('pharmacovigilance', 'pharmacology'), ...fields('pharmaceuticals')],
  },
  {
    email: 'milo.fen@example.com',
    terms: [
      ...skills('patient recruitment', 'clinical trial management'),
      ...fields('healthcare', 'public health'),
    ],
  },
  {
    email: 'anya.sol@example.com',
    terms: [
      ...skills('medical writing', 'regulatory writing'),
      ...fields('healthcare', 'oncology'),
    ],
  },
  {
    email: 'cato.wynn@example.com',
    terms: [...skills('clinical data management', 'sas'), ...fields('healthcare')],
  },
  {
    email: 'bria.lorne@example.com',
    terms: [...skills('protocol review', 'oncology'), ...fields('healthcare', 'oncology')],
  },
  {
    email: 'oren.pike@example.com',
    terms: [...skills('epidemiology', 'statistical analysis'), ...fields('public health')],
  },
  {
    email: 'zella.march@example.com',
    terms: [...skills('pharmacology', 'pharmacokinetics'), ...fields('pharmaceuticals')],
  },
  {
    email: 'ivo.dalen@example.com',
    terms: [...skills('clinical research', 'protocol review'), ...fields('healthcare')],
  },
  {
    email: 'nara.bell@example.com',
    terms: [...fields('healthcare', 'oncology')],
  },
  {
    email: 'soren.quill@example.com',
    terms: [
      ...skills('financial modelling', 'valuation', 'discounted cash flow'),
      ...fields('finance', 'private equity'),
    ],
  },
  {
    email: 'priya.noll@example.com',
    terms: [...skills('valuation', 'financial analysis'), ...fields('finance', 'banking')],
  },
  {
    email: 'ewan.cress@example.com',
    terms: [...skills('financial modelling', 'lbo modelling', 'audit'), ...fields('finance')],
  },
  {
    email: 'mara.voss@example.com',
    terms: [...skills('equity research', 'valuation'), ...fields('finance', 'equities')],
  },
  {
    email: 'tobin.hale@example.com',
    terms: [...skills('credit risk', 'financial modelling', 'python'), ...fields('finance')],
  },
  {
    email: 'leonie.fisk@example.com',
    terms: [
      ...skills('valuation', 'financial reporting'),
      ...fields('finance', 'asset management'),
    ],
  },
  {
    email: 'arlo.penn@example.com',
    terms: [...skills('market risk', 'risk management'), ...fields('finance', 'banking')],
  },
  {
    email: 'zuri.kade@example.com',
    terms: [...skills('management accounting', 'financial analysis'), ...fields('finance')],
  },
  {
    email: 'noemi.rusk@example.com',
    terms: [
      ...skills('discounted cash flow', 'financial modelling'),
      ...fields('finance', 'venture capital'),
    ],
  },
  {
    email: 'pavel.dorn@example.com',
    terms: [...skills('derivatives', 'financial modelling', 'python'), ...fields('finance')],
  },
  {
    email: 'yara.flint@example.com',
    terms: [...skills('financial modelling', 'm&a', 'due diligence'), ...fields('finance')],
  },
  {
    email: 'kian.moss@example.com',
    terms: [...skills('actuarial', 'risk management'), ...fields('finance', 'insurance')],
  },
  {
    email: 'elva.shore@example.com',
    terms: [
      ...skills('portfolio management', 'financial reporting'),
      ...fields('finance', 'asset management'),
    ],
  },
  {
    email: 'rafi.bloom@example.com',
    terms: [...skills('internal audit', 'accounting'), ...fields('finance', 'banking')],
  },
  {
    email: 'mirela.stone@example.com',
    terms: [...skills('contract review', 'contract drafting'), ...fields('legal', 'corporate law')],
  },
  {
    email: 'cassian.roe@example.com',
    terms: [...skills('contract review', 'due diligence', 'legal drafting'), ...fields('legal')],
  },
  {
    email: 'fenna.lake@example.com',
    terms: [...skills('contract review', 'privacy', 'gdpr'), ...fields('legal', 'technology')],
  },
  {
    email: 'jory.ash@example.com',
    terms: [...skills('contract review', 'legal research'), ...fields('legal', 'employment law')],
  },
  {
    email: 'veda.cross@example.com',
    terms: [...skills('legal research', 'litigation'), ...fields('legal', 'professional services')],
  },
  {
    email: 'lucan.grey@example.com',
    terms: [...skills('contract drafting', 'privacy'), ...fields('legal', 'technology')],
  },
  {
    email: 'sia.hart@example.com',
    terms: [...skills('contract review', 'legal drafting'), ...fields('legal')],
  },
  {
    email: 'bram.cole@example.com',
    terms: [
      ...skills('contract review', 'regulatory compliance', 'anti-money laundering'),
      ...fields('legal', 'financial regulation'),
    ],
  },
  {
    email: 'elara.wren@example.com',
    terms: [
      ...skills('contract drafting', 'legal research'),
      ...fields('legal', 'intellectual property'),
    ],
  },
  {
    email: 'tavi.knox@example.com',
    terms: [
      ...skills('contract review', 'legal drafting', 'project management'),
      ...fields('legal'),
    ],
  },
  {
    email: 'mina.faye@example.com',
    terms: [...skills('contract review', 'legal research'), ...fields('legal', 'corporate law')],
  },
  {
    email: 'ronan.blue@example.com',
    terms: [...skills('privacy', 'gdpr', 'contract drafting'), ...fields('legal', 'technology')],
  },
  {
    email: 'cleo.ward@example.com',
    terms: [...skills('legal research', 'contract review'), ...fields('legal', 'employment law')],
  },
  {
    email: 'ari.sable@example.com',
    terms: [...fields('legal', 'corporate law')],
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
