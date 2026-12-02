import { describe, expect, it } from 'vitest';
import { cleanCvText, mentions, quoteFinder } from './text.js';

const find = (text: string, quote: string) => {
  const saved = cleanCvText(text);
  const found = quoteFinder(saved)(quote, 'other');
  if (found !== null) expect(saved.slice(found.start, found.end)).toBe(found.quote);
  return found?.quote ?? null;
};

describe('finding a quote', () => {
  it('finds an exact quote, and allows for spacing and line breaks', () => {
    expect(find('Senior   nurse\r\nat  Example Clinic', 'Senior nurse at Example Clinic')).toBe(
      'Senior nurse\nat Example Clinic',
    );
    expect(find('A\u00a0B testing', 'A B testing')).toBe('A B testing');
    expect(find('a\tb c', 'a\n b  c')).toBe('a b c');
  });

  it('allows for accents typed another way, PDF ligatures and invisible characters', () => {
    expect(find('Cafe\u0301 manager', 'Café manager')).toBe('Café manager');
    expect(find('Cliﬃord oﬃce ﬁnance', 'office finance')).toBe('office finance');
    expect(find('finan\u00adcial mod\u200belling', 'financial modelling')).toBe(
      'financial modelling',
    );
  });

  it.each([
    ['invented', 'Led a team of nurses', 'Led a team of doctors'],
    ['another case', 'Led a team', 'led a team'],
    ['a changed digit', 'Managed 12 trials', 'Managed 13 trials'],
    ['a changed accent', 'Café manager', 'Cafe manager'],
    ['other punctuation', 'Audit, risk', 'Audit risk'],
    ['a curly quote', "Master's degree", 'Master’s degree'],
    ['another dash', 'risk – audit', 'risk - audit'],
    ['a joined hyphen', 'finan-\ncial risk', 'financial risk'],
    ['a superscript', 'grew 10² sites', 'grew 102 sites'],
    ['full-width letters', 'ＳＱＬ reports', 'SQL reports'],
    ['a look-alike letter', 'Audit', 'Аudit'],
    ['skipped words', 'Led the large team', 'Led ... team'],
    ['part of a word', 'JavaScript expert', 'Java'],
    ['the end of a word', 'ungraded work', 'graded'],
    ['before a symbol', 'ABC++ tools', 'ABC'],
    ['half an accent', 'cafe\u0331 owner', 'cafe'],
    ['across pages', 'Senior nurse\fExample Clinic', 'Senior nurse Example Clinic'],
    ['a page break', 'Senior nurse\fExample Clinic', 'Senior nurse\fExample Clinic'],
    ['too short', 'Go developer', 'Go'],
    ['only punctuation', 'a ------ b', '------'],
    ['empty', 'text', '   '],
    ['too long', 'word '.repeat(60), 'word '.repeat(60)],
  ])('refuses one that is %s', (_name, text, quote) => {
    expect(find(text, quote)).toBeNull();
  });

  it('skips a match inside a word, but finds a whole one later', () => {
    const found = quoteFinder('JavaScript and Java')('Java', 'skills');
    expect(found).toMatchObject({ start: 15, end: 19 });
  });
});

describe('cleaning CV text', () => {
  it('removes common contact details, but keeps dates and numbers', () => {
    const text = cleanCvText(
      'Sam Example sam.example+cv@example.com +44 20 7946 0000 (555) 010-0199\n' +
        'https://example.com/me linkedin.com/in/sam\n2015 - 2021, 2022-03, 120 sites, 1,000,000 rows',
    );
    expect(text).not.toMatch(/@|7946|0199|example\.com|linkedin/);
    expect(text).toContain('2015 - 2021, 2022-03, 120 sites, 1,000,000 rows');
    expect(quoteFinder(text)('Sam Example [removed]', 'other')).toBeNull();
  });

  it('gives the same text when it is cleaned twice', () => {
    const once = cleanCvText(' \ufeffA \r\n\r\n\r\n\r\n B\u0000C \f\f D\u2028E ');
    expect(once).toBe('A\n\nB C\fD\nE');
    expect(cleanCvText(once)).toBe(once);
  });
});

it('only matches a value as whole words, and ignores letter case', () => {
  expect(mentions('Lead Nurse,\nExample Clinic', 'lead nurse, example')).toBe(true);
  expect(mentions('Lead Nurse', 'Nur')).toBe(false);
  expect(mentions('From 2015', '201')).toBe(false);
  expect(mentions('anything', ' ')).toBe(false);
});
