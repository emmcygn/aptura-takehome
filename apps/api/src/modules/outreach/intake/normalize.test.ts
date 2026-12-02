import { describe, expect, it } from 'vitest';
import {
  cleanText,
  nameFromParts,
  normalizeCountry,
  normalizeEmailStrict,
  normalizeLinkedinStrict,
  normalizeNpiStrict,
  normalizeOrcidStrict,
  normalizePartialDate,
  normalizePhoneE164,
  parseFullName,
} from './normalize.js';

const value = <T>(result: { ok: true; value: T } | { ok: false; code: string }) =>
  result.ok ? result.value : `!${result.code}`;

describe('phones to E.164', () => {
  it.each([
    ['+1 (202) 555-0147', 'US', '+12025550147'],
    ['202-555-0147', 'US', '+12025550147'],
    ['1-202-555-0147', 'US', '+12025550147'],
    ['tel:+44 20 7946 0018', 'US', '+442079460018'],
    ['020 7946 0018', 'GB', '+442079460018'],
    ['0044 20 7946 0018', 'US', '+442079460018'],
    ['087 555 0142', 'IE', '+353875550142'],
    ['(0)30 1234567', 'DE', '+49301234567'],
    ['+33 6 12 34 56 78', 'FR', '+33612345678'],
  ])('%s in %s → %s', (input, country, expected) => {
    expect(value(normalizePhoneE164(input, country))).toEqual({ e164: expected, extension: null });
  });

  it('keeps an extension apart', () => {
    expect(value(normalizePhoneE164('202-555-0147 ext. 12'))).toEqual({
      e164: '+12025550147',
      extension: '12',
    });
    expect(value(normalizePhoneE164('+1 202 555 0147 x9'))).toEqual({
      e164: '+12025550147',
      extension: '9',
    });
  });

  it.each([
    ['call me maybe', 'phone_invalid'],
    ['555-0199', 'phone_invalid'], // seven digits: no area code
    ['055-555-0147', 'phone_invalid'], // area code cannot start with 0
    ['+1 202 155 0147', 'phone_invalid'], // nor the exchange with 1, even written internationally
    ['+1 202 555 0147 +2', 'phone_invalid'],
    ['+123', 'phone_invalid'],
    ['+1234567890123456', 'phone_invalid'],
    ['', 'phone_invalid'],
  ])('refuses %j', (input, code) => {
    expect(value(normalizePhoneE164(input))).toBe(`!${code}`);
  });

  it('cannot read a national number from a country it does not know', () => {
    expect(value(normalizePhoneE164('0812 345 678', 'ZZ'))).toBe('!phone_country_unknown');
  });
});

describe('emails', () => {
  it.each([
    ['  Lena.Ortiz@Example.COM ', 'lena.ortiz@example.com'],
    ['mailto:ada@example.com', 'ada@example.com'],
    ['Ada Example <ada+sourcing@example.com>', 'ada+sourcing@example.com'],
    ["o'brien@example.com", "o'brien@example.com"],
    ['first.last@sub.example.co.uk', 'first.last@sub.example.co.uk'],
    ['u\u200b@example.com', 'u@example.com'],
  ])('%j → %s', (input, expected) => {
    expect(value(normalizeEmailStrict(input))).toBe(expected);
  });

  it.each([
    'hollis.example@',
    'bram.example@example',
    'two@@example.com',
    'a@b@example.com',
    'double..dot@example.com',
    '.lead@example.com',
    'user@-bad.example.com',
    'user@example.c0m',
    '"quoted"@example.com',
    'user@[192.0.2.1]',
    'jöhn@example.com',
    `${'x'.repeat(65)}@example.com`,
  ])('refuses %j', (input) => {
    expect(value(normalizeEmailStrict(input))).toBe('!email_invalid');
  });
});

describe('names', () => {
  it.each([
    [
      'Dr. Lena Ortiz, MD',
      {
        prefix: 'Dr.',
        given: 'Lena',
        middle: null,
        family: 'Ortiz',
        suffix: 'MD',
        full: 'Dr. Lena Ortiz, MD',
      },
    ],
    [
      'Okafor, Adaeze, MD',
      {
        prefix: null,
        given: 'Adaeze',
        middle: null,
        family: 'Okafor',
        suffix: 'MD',
        full: 'Adaeze Okafor, MD',
      },
    ],
    [
      'Prof. Ingeborg Example-Lund',
      {
        prefix: 'Prof.',
        given: 'Ingeborg',
        middle: null,
        family: 'Example-Lund',
        suffix: null,
        full: 'Prof. Ingeborg Example-Lund',
      },
    ],
    [
      'Ludwig van der Berg',
      {
        prefix: null,
        given: 'Ludwig',
        middle: null,
        family: 'van der Berg',
        suffix: null,
        full: 'Ludwig van der Berg',
      },
    ],
    [
      'MARIA JOSE DE LA CRUZ',
      {
        prefix: null,
        given: 'Maria',
        middle: 'Jose',
        family: 'de la Cruz',
        suffix: null,
        full: 'Maria Jose de la Cruz',
      },
    ],
    [
      "siobhán o'brien",
      {
        prefix: null,
        given: 'Siobhán',
        middle: null,
        family: "O'Brien",
        suffix: null,
        full: "Siobhán O'Brien",
      },
    ],
    [
      'Anh Do',
      { prefix: null, given: 'Anh', middle: null, family: 'Do', suffix: null, full: 'Anh Do' },
    ],
    [
      'Anh Do D.O.',
      {
        prefix: null,
        given: 'Anh',
        middle: null,
        family: 'Do',
        suffix: 'D.O.',
        full: 'Anh Do, D.O.',
      },
    ],
    [
      'Teuila',
      { prefix: null, given: 'Teuila', middle: null, family: null, suffix: null, full: 'Teuila' },
    ],
    [
      'DeAndre McAllister Jr',
      {
        prefix: null,
        given: 'DeAndre',
        middle: null,
        family: 'McAllister',
        suffix: 'Jr',
        full: 'DeAndre McAllister, Jr',
      },
    ],
  ])('%j', (input, expected) => {
    expect(value(parseFullName(input))).toEqual(expected);
  });

  it.each([
    ['Rufus 3000', '!name_invalid'],
    ['<script>x</script>', '!name_invalid'],
    ['   ', '!name_missing'],
    ['‮​', '!name_missing'],
    ['a b c d e f g h i j k l m', '!name_invalid'],
  ])('refuses %j', (input, expected) => {
    expect(value(parseFullName(input))).toBe(expected);
  });

  it('builds the display form from parts and fixes shouting', () => {
    expect(value(nameFromParts({ given: 'ADA', family: 'EXAMPLE', prefix: 'Dr.' }))).toMatchObject({
      full: 'Dr. Ada Example',
    });
    expect(value(nameFromParts({ given: null, family: null }))).toBe('!name_missing');
    expect(value(nameFromParts({ given: 'R2', family: 'D2' }))).toBe('!name_invalid');
  });
});

describe('identifiers', () => {
  it('checks the NPI Luhn digit', () => {
    expect(value(normalizeNpiStrict('1234567893'))).toBe('1234567893');
    expect(value(normalizeNpiStrict('1555-000-003'))).toBe('1555000003');
    expect(value(normalizeNpiStrict('1555000004'))).toBe('!npi_invalid');
    expect(value(normalizeNpiStrict('3555000003'))).toBe('!npi_invalid');
  });

  it('checks the ORCID check digit, X included', () => {
    expect(value(normalizeOrcidStrict('https://orcid.org/0000-0002-1825-0097'))).toBe(
      '0000-0002-1825-0097',
    );
    expect(value(normalizeOrcidStrict('000000034567890x'))).toBe('0000-0003-4567-890X');
    expect(value(normalizeOrcidStrict('0000-0002-1825-0098'))).toBe('!orcid_invalid');
  });

  it('takes a LinkedIn profile URL or slug, never a company page', () => {
    expect(value(normalizeLinkedinStrict('https://www.linkedin.com/in/Lena-Ortiz/?trk=x'))).toBe(
      'lena-ortiz',
    );
    expect(value(normalizeLinkedinStrict('uk.linkedin.com/in/ada-example'))).toBe('ada-example');
    expect(value(normalizeLinkedinStrict('thaddeus-example-01'))).toBe('thaddeus-example-01');
    expect(value(normalizeLinkedinStrict('https://www.linkedin.com/company/example-co'))).toBe(
      '!linkedin_invalid',
    );
    expect(value(normalizeLinkedinStrict('https://evil.example/linkedin.com/in/x'))).toBe(
      '!linkedin_invalid',
    );
  });
});

describe('dates, places and free text', () => {
  const today = new Date('2026-12-02T12:00:00Z');
  it.each([
    ['2019', '2019'],
    ['2019-03', '2019-03'],
    ['2024-02-29', '2024-02-29'],
    ['Mar 2019', '2019-03'],
    ['02 Dec 2026', '2026-12-02'],
    ['2023-02-29', '!date_invalid'],
    ['2019-13', '!date_invalid'],
    ['1850', '!date_invalid'],
    ['2031-01', '!date_future'],
    ['soon', '!date_invalid'],
  ])('%s → %s', (input, expected) => {
    expect(value(normalizePartialDate(input, today))).toBe(expected);
  });

  it('reads country codes and common names', () => {
    expect(value(normalizeCountry('uk'))).toBe('GB');
    expect(value(normalizeCountry('Sweden'))).toBe('SE');
    expect(value(normalizeCountry('Atlantis'))).toBe('!country_invalid');
  });

  it('strips controls, zero-width and bidi characters and collapses space', () => {
    expect(cleanText('Great‮ teacher.​\n\tReads  well', 100)).toBe('Great teacher. Reads well');
    expect(cleanText('x'.repeat(20), 5)).toBe('xxxxx');
    expect(cleanText('\u0000\u0007', 5)).toBeNull();
  });
});
