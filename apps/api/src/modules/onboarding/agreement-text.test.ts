import { contractTemplates, contractTemplateVersions, newId } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { checkAgreement } from '@aptura/ports';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { TEST_PASSWORD } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { hasAgreementText } from './agreement-text.js';
import { buildMsaData, fillMsaTemplate, readSigner, renderMsa } from './msa.js';

const CLAUSE = 'The Expert keeps all client material confidential.';

/** The same text, with nothing filled in. */
const check = (text: string) => hasAgreementText({ template: text, filled: text });

describe('whether a template has real text', () => {
  it.each([
    ['one clause', CLAUSE],
    ['a numbered clause', `# Agreement\n\n1. ${CLAUSE}`],
    ['a clause on two lines', 'The Expert keeps all client\nmaterial confidential.'],
    ['a clause with fields', '{{legal_name}} keeps all client material confidential.'],
    ['Windows line endings', `# Agreement\r\n\r\n${CLAUSE}\r\n`],
    ['accented letters', 'L’expert préserve la confidentialité des données.'],
  ])('accepts %s', (_name, text) => {
    expect(check(text)).toBe(true);
  });

  it.each([
    ['nothing', ''],
    ['only spaces', ' \n\t\r\n '],
    ['only a heading', '# The Expert keeps all client material confidential.'],
    ['an indented heading', '   ## The Expert keeps all client material confidential.'],
    ['an underlined heading', 'The Expert keeps all client material confidential.\n====='],
    ['only fields', '{{effective_date}}\n\n{{pay_terms}}'],
    ['fields with long names', '{{the expert keeps all client material confidential.}}'],
    ['headings, fields and labels', '# Agreement\n\n{{pay_terms}}\n\nSigned: {{signer_name}}'],
    ['a few joining words', 'Made on {{effective_date}} with {{legal_name}} of {{country}}.'],
    ['words that never make a sentence', 'Master services agreement for all experts'],
    ['punctuation', '... --- ... !!! ???'],
    ['numbers', '1. 2. 3. 4. 5. 6.'],
    ['letters that show as blank', `${Array(8).fill(String.fromCodePoint(0x3164)).join(' ')}.`],
  ])('refuses %s', (_name, text) => {
    expect(check(text)).toBe(false);
  });

  it('checks the template and its filled-in text separately', () => {
    // Values filled into the fields never count as the agreement's own text.
    expect(hasAgreementText({ template: '{{legal_name}}', filled: CLAUSE })).toBe(false);
    expect(hasAgreementText({ template: CLAUSE, filled: '# Agreement' })).toBe(false);
  });

  it('stays fast on long text with no sentence', () => {
    const start = performance.now();
    for (const part of ['{{', '# ', 'a ', '{{a}} ', '\n=']) {
      expect(check(part.repeat(50_000))).toBe(false);
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('the seeded MSA', () => {
  const database = useTestDatabase();

  it('has real text, and the whole agreement can be signed', async () => {
    await seed(database.db, { password: TEST_PASSWORD });
    const versions = await database.db
      .select({ body: contractTemplateVersions.body })
      .from(contractTemplateVersions)
      .innerJoin(contractTemplates, eq(contractTemplates.id, contractTemplateVersions.templateId))
      .where(eq(contractTemplates.key, 'msa'));
    expect(versions).toHaveLength(1);
    const body = versions[0]?.body ?? '';
    const data = buildMsaData({
      body,
      effectiveDate: '2026-12-02',
      legalName: 'Zoë O’Neil & <Sons>',
      country: 'GB',
      email: 'zoe@example.test',
      offerTerms: (['EUR', 'INR'] as const).map((currency) => ({
        offerId: newId(),
        terms: {
          rateMinor: 4_500,
          currency,
          rateUnit: 'task',
          hoursPerWeek: null,
          startsOn: null,
        },
      })),
    });
    const filled = fillMsaTemplate(body, data);
    expect(hasAgreementText({ template: body, filled })).toBe(true);
    expect(data.contract_text.startsWith(filled)).toBe(true);
    expect(filled).not.toContain('Pay:');
    expect(data.contract_text).toContain('Pay: €45 per task (EUR)');
    expect(data.contract_text).toContain('Pay: ₹45 per task (INR)');
    await expect(
      checkAgreement({ contractId: newId(), ...renderMsa(data), signer: readSigner(data) }),
    ).resolves.toBeUndefined();
  });
});
