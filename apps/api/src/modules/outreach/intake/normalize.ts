/*
 * Pure normalisers for the intake gateway. Each returns the canonical value or
 * a fixed reason code. None of them ever puts the input value into a reason,
 * because reasons are saved and shown, and inputs are personal data.
 */

export type Normalized<T> = { ok: true; value: T } | { ok: false; code: string };

const ok = <T>(value: T): Normalized<T> => ({ ok: true, value });
const fail = <T = never>(code: string): Normalized<T> => ({ ok: false, code });

// ---------------------------------------------------------------------------
// Untrusted free text

/** C0/C1 controls, zero-width characters, bidi overrides and isolates, BOM. */
const INVISIBLE =
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/**
 * Every string from a source is data, never instructions or markup: NFC,
 * invisible and control characters removed, whitespace collapsed, capped.
 * The ops app renders it as text, and nothing passes it to a template or a
 * model as instructions. Returns null for an empty result.
 */
export function cleanText(value: string, max: number): string | null {
  const cleaned = value.normalize('NFC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > max ? cleaned.slice(0, max).trimEnd() : cleaned;
}

/** Like `cleanText`, but too long is an error rather than a cut. */
export function strictText(
  value: string,
  max: number,
  code = 'too_long',
): Normalized<string | null> {
  const cleaned = value.normalize('NFC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length > max) return fail(code);
  return ok(cleaned.length === 0 ? null : cleaned);
}

// ---------------------------------------------------------------------------
// Email

/** The common subset every mail system accepts; exotic RFC 5322 forms are refused, not guessed at. */
const LOCAL = /^[a-z0-9_'+-]+(\.[a-z0-9_'+-]+)*$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Lower-case, `mailto:` and a `Name <addr>` wrapper removed. Rejects quoted
 * local parts, IP-literal domains, non-ASCII, consecutive dots and a
 * missing or numeric top-level domain. Gmail dots are kept: they are a
 * different address on most providers.
 */
export function normalizeEmailStrict(value: string): Normalized<string> {
  let email = value.normalize('NFC').replace(INVISIBLE, '').trim();
  const wrapped = /^[^<>]*<([^<>]+)>$/.exec(email);
  if (wrapped?.[1]) email = wrapped[1].trim();
  email = email.replace(/^mailto:/i, '').toLowerCase();
  if (email.length === 0 || email.length > 254) return fail('email_invalid');
  if (/[^\x21-\x7e]/.test(email)) return fail('email_invalid');
  const at = email.lastIndexOf('@');
  if (at <= 0 || email.indexOf('@') !== at) return fail('email_invalid');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || !LOCAL.test(local)) return fail('email_invalid');
  const labels = domain.split('.');
  if (labels.length < 2 || labels.some((label) => !LABEL.test(label))) return fail('email_invalid');
  const tld = labels[labels.length - 1] ?? '';
  if (!/^[a-z]{2,63}$/.test(tld) || local.endsWith("'")) return fail('email_invalid');
  return ok(email);
}

// ---------------------------------------------------------------------------
// Phone (E.164)

/** Calling codes and trunk prefixes for the countries a national number may come from. */
const COUNTRY_PHONE: Readonly<
  Record<string, { code: string; trunk?: string; national: [number, number] }>
> = {
  US: { code: '1', national: [10, 10] },
  CA: { code: '1', national: [10, 10] },
  GB: { code: '44', trunk: '0', national: [9, 10] },
  IE: { code: '353', trunk: '0', national: [7, 9] },
  DE: { code: '49', trunk: '0', national: [6, 11] },
  FR: { code: '33', trunk: '0', national: [9, 9] },
  ES: { code: '34', national: [9, 9] },
  IT: { code: '39', national: [6, 11] },
  NL: { code: '31', trunk: '0', national: [9, 9] },
  CH: { code: '41', trunk: '0', national: [9, 9] },
  SE: { code: '46', trunk: '0', national: [7, 9] },
  AU: { code: '61', trunk: '0', national: [9, 9] },
  NZ: { code: '64', trunk: '0', national: [8, 10] },
  IN: { code: '91', trunk: '0', national: [10, 10] },
  SG: { code: '65', national: [8, 8] },
  JP: { code: '81', trunk: '0', national: [9, 10] },
  BR: { code: '55', trunk: '0', national: [10, 11] },
  MX: { code: '52', national: [10, 10] },
};

export interface Phone {
  e164: string;
  extension: string | null;
}

/**
 * To E.164. `+` or `00` means international. Otherwise the number is read in
 * `country` (ISO 3166 alpha-2, default US) and its trunk prefix dropped. An
 * extension (`x12`, `ext. 12`, `#12`) is kept apart. Letters, a second `+`,
 * or a length outside 8–15 digits is refused.
 */
export function normalizePhoneE164(value: string, country = 'US'): Normalized<Phone> {
  let text = value.normalize('NFKC').replace(INVISIBLE, '').trim().toLowerCase();
  if (text.length === 0 || text.length > 40) return fail('phone_invalid');
  text = text.replace(/^tel:/, '');
  let extension: string | null = null;
  const ext = /\s*(?:ext\.?|extension|x|#)\s*(\d{1,6})$/.exec(text);
  if (ext?.[1]) {
    extension = ext[1];
    text = text.slice(0, ext.index);
  }
  if (!/^\+?[\d\s().\-/]+$/.test(text)) return fail('phone_invalid');
  if (text.indexOf('+') > 0) return fail('phone_invalid');
  let digits = text.replace(/\D/g, '');
  let international = text.startsWith('+');
  if (!international && digits.startsWith('00')) {
    digits = digits.slice(2);
    international = true;
  }
  if (!international) {
    const rule = COUNTRY_PHONE[country.toUpperCase()];
    if (rule === undefined) return fail('phone_country_unknown');
    if (rule.code === '1' && digits.length === 11 && digits.startsWith('1'))
      digits = digits.slice(1);
    if (rule.trunk !== undefined && digits.startsWith(rule.trunk))
      digits = digits.slice(rule.trunk.length);
    const [min, max] = rule.national;
    if (digits.length < min || digits.length > max) return fail('phone_invalid');
    digits = rule.code + digits;
  }
  if (digits.length < 8 || digits.length > 15 || digits.startsWith('0'))
    return fail('phone_invalid');
  // North American numbers: area code and exchange never start with 0 or 1.
  if (
    digits.length === 11 &&
    digits.startsWith('1') &&
    (/^[01]/.test(digits.slice(1)) || /^[01]/.test(digits.slice(4)))
  ) {
    return fail('phone_invalid');
  }
  return ok({ e164: `+${digits}`, extension });
}

// ---------------------------------------------------------------------------
// Identifiers

/** NPI: ten digits whose Luhn check (with the 80840 prefix) passes. */
export function normalizeNpiStrict(value: string): Normalized<string> {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^[12]\d{9}$/.test(digits)) return fail('npi_invalid');
  return luhnValid(`80840${digits}`) ? ok(digits) : fail('npi_invalid');
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** ORCID `0000-0002-1825-0097`, from a bare ID or an orcid.org URL, with its ISO 7064 check digit. */
export function normalizeOrcidStrict(value: string): Normalized<string> {
  const text = value.trim().replace(/^https?:\/\/(www\.)?orcid\.org\//i, '');
  const match = /^(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dX])$/i.exec(text);
  if (!match) return fail('orcid_invalid');
  const id = `${match[1]}${match[2]}${match[3]}${match[4]?.toUpperCase()}`;
  let total = 0;
  for (const char of id.slice(0, 15)) total = (total + Number(char)) * 2;
  const check = (12 - (total % 11)) % 11;
  const expected = check === 10 ? 'X' : String(check);
  if (id[15] !== expected) return fail('orcid_invalid');
  return ok(`${id.slice(0, 4)}-${id.slice(4, 8)}-${id.slice(8, 12)}-${id.slice(12)}`);
}

/** A LinkedIn profile URL or bare slug, to the lower-case slug. Company and search URLs are refused. */
export function normalizeLinkedinStrict(value: string): Normalized<string> {
  const text = value.trim();
  const url =
    /^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([^/?#\s]+)\/?(?:[?#].*)?$/i.exec(text);
  let slug = url?.[1] ?? (/^[^/:?#\s]+$/.test(text) ? text : null);
  if (slug === null) return fail('linkedin_invalid');
  try {
    slug = decodeURIComponent(slug).toLowerCase();
  } catch {
    return fail('linkedin_invalid');
  }
  return /^[a-z0-9-]{3,100}$/.test(slug) ? ok(slug) : fail('linkedin_invalid');
}

// ---------------------------------------------------------------------------
// Names

const PREFIXES = new Set([
  'dr',
  'prof',
  'professor',
  'mr',
  'mrs',
  'ms',
  'mx',
  'miss',
  'sir',
  'dame',
  'rev',
]);
const SUFFIXES = new Set([
  'md',
  'do',
  'phd',
  'dphil',
  'mba',
  'jd',
  'rn',
  'np',
  'pa',
  'pa-c',
  'dds',
  'dmd',
  'pharmd',
  'mph',
  'msc',
  'ms',
  'ma',
  'bsc',
  'frcp',
  'frcs',
  'facp',
  'facc',
  'jr',
  'sr',
  'ii',
  'iii',
  'iv',
  'esq',
]);
const AMBIGUOUS_SUFFIXES = new Set(['do', 'ma', 'pa', 'ms', 'sr']);
const PARTICLES = new Set([
  'van',
  'von',
  'der',
  'den',
  'de',
  'del',
  'della',
  'di',
  'da',
  'du',
  'la',
  'le',
  'dos',
  'das',
  'bin',
  'al',
  'ter',
  'ten',
  'st',
]);
const NAME_TOKEN = /^[\p{L}\p{M}][\p{L}\p{M}'’.-]*$/u;

export interface NameParts {
  full: string;
  given: string | null;
  middle: string | null;
  family: string | null;
  prefix: string | null;
  suffix: string | null;
}

const token = (value: string) => value.toLowerCase().replace(/\./g, '');

/** Fixes ALL CAPS or all lower case; leaves mixed case (McDonald, DeAndre) alone. */
function fixCase(word: string): string {
  if (word !== word.toUpperCase() && word !== word.toLowerCase()) return word;
  const lower = word.toLowerCase();
  if (PARTICLES.has(lower)) return lower;
  return lower.replace(
    /(^|[-'’])(\p{L})/gu,
    (_m, sep: string, letter: string) => sep + letter.toUpperCase(),
  );
}

/**
 * Splits a full name into parts: honorifics to `prefix`, post-nominals to
 * `suffix`, `Family, Given` comma form, and particles (van der, de la) kept
 * with the family name. A single word is a given name. Digits, symbols and
 * more than 12 words are refused.
 */
export function parseFullName(value: string): Normalized<NameParts> {
  const text = cleanText(value, 300);
  if (text === null) return fail('name_missing');
  if (text.length > 200) return fail('name_invalid');
  const pieces = text
    .split(',')
    .map((piece) => piece.trim())
    .filter(Boolean);
  let main = pieces[0] ?? '';
  const suffixes: string[] = [];
  let swapped: string | null = null;
  for (const piece of pieces.slice(1)) {
    const words = piece.split(' ');
    if (words.every((word) => SUFFIXES.has(token(word)))) suffixes.push(...words);
    else if (swapped === null && pieces.length >= 2 && piece === pieces[1]) swapped = piece;
    else return fail('name_invalid');
  }
  if (swapped !== null) main = `${swapped} ${main}`;
  let words = main.split(' ').filter(Boolean);
  const prefixes: string[] = [];
  while (words.length > 1 && PREFIXES.has(token(words[0] ?? ''))) prefixes.push(words.shift()!);
  // "Anh Do" is a family name, "Anh Do, DO" or "D.O." a degree: ambiguous ones need a comma or dots.
  const trailingSuffix = (word: string) =>
    SUFFIXES.has(token(word)) && (!AMBIGUOUS_SUFFIXES.has(token(word)) || word.includes('.'));
  while (words.length > 1 && trailingSuffix(words[words.length - 1] ?? ''))
    suffixes.unshift(words.pop()!);
  if (words.length === 0 || words.length > 12) return fail('name_invalid');
  if (!words.every((word) => NAME_TOKEN.test(word))) return fail('name_invalid');
  words = words.map(fixCase);
  const given = words[0] ?? null;
  let familyStart = words.length - 1;
  while (familyStart > 1 && PARTICLES.has((words[familyStart - 1] ?? '').toLowerCase()))
    familyStart -= 1;
  const family = words.length > 1 ? words.slice(familyStart).join(' ') : null;
  const middle = words.length > 2 ? words.slice(1, familyStart).join(' ') || null : null;
  const prefix = prefixes.length > 0 ? prefixes.join(' ') : null;
  const suffix = suffixes.length > 0 ? suffixes.join(', ') : null;
  return ok(composeName({ given, middle, family, prefix, suffix }));
}

/** Validates separately supplied parts and builds the display form. */
export function nameFromParts(parts: {
  given?: string | null;
  middle?: string | null;
  family?: string | null;
  prefix?: string | null;
  suffix?: string | null;
}): Normalized<NameParts> {
  const out: Record<string, string | null> = {};
  for (const key of ['given', 'middle', 'family', 'prefix', 'suffix'] as const) {
    const raw = parts[key];
    const text = raw == null ? null : cleanText(raw, 200);
    if (text !== null && text.length > 100) return fail('name_invalid');
    if (text !== null && (key === 'given' || key === 'middle' || key === 'family')) {
      if (!text.split(' ').every((word) => NAME_TOKEN.test(word))) return fail('name_invalid');
      out[key] = text.split(' ').map(fixCase).join(' ');
    } else out[key] = text;
  }
  if (out.given == null && out.family == null) return fail('name_missing');
  return ok(
    composeName({
      given: out.given ?? null,
      middle: out.middle ?? null,
      family: out.family ?? null,
      prefix: out.prefix ?? null,
      suffix: out.suffix ?? null,
    }),
  );
}

function composeName(parts: Omit<NameParts, 'full'>): NameParts {
  const core = [parts.prefix, parts.given, parts.middle, parts.family].filter(Boolean).join(' ');
  return { ...parts, full: parts.suffix ? `${core}, ${parts.suffix}` : core };
}

// ---------------------------------------------------------------------------
// Dates and places

/** `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, a real date between 1900 and `today`. Also `Mon YYYY` and `DD Mon YYYY`. */
export function normalizePartialDate(value: string, today = new Date()): Normalized<string> {
  const text = value.trim();
  const months = [
    'jan',
    'feb',
    'mar',
    'apr',
    'may',
    'jun',
    'jul',
    'aug',
    'sep',
    'oct',
    'nov',
    'dec',
  ];
  let year: number;
  let month: number | null;
  let day: number | null;
  let match: RegExpExecArray | null;
  if ((match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(text))) {
    year = Number(match[1]);
    month = match[2] ? Number(match[2]) : null;
    day = match[3] ? Number(match[3]) : null;
  } else if ((match = /^(?:(\d{1,2})\s+)?([a-z]{3})[a-z]*\.?\s+(\d{4})$/i.exec(text))) {
    const index = months.indexOf((match[2] ?? '').toLowerCase());
    if (index < 0) return fail('date_invalid');
    year = Number(match[3]);
    month = index + 1;
    day = match[1] ? Number(match[1]) : null;
  } else return fail('date_invalid');
  if (year < 1900 || (month !== null && (month < 1 || month > 12))) return fail('date_invalid');
  if (day !== null && month !== null) {
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return fail('date_invalid');
  }
  const iso = [
    String(year),
    month && String(month).padStart(2, '0'),
    day && String(day).padStart(2, '0'),
  ]
    .filter(Boolean)
    .join('-');
  const todayIso = today.toISOString().slice(0, iso.length);
  if (iso > todayIso) return fail('date_future');
  return ok(iso);
}

/** Compares partial dates by their earliest possible day. */
export function partialDateBefore(start: string, end: string): boolean {
  return (
    start.slice(0, Math.min(start.length, end.length)) <=
    end.slice(0, Math.min(start.length, end.length))
  );
}

const COUNTRY_NAMES: Readonly<Record<string, string>> = {
  'united states': 'US',
  usa: 'US',
  'united states of america': 'US',
  us: 'US',
  'united kingdom': 'GB',
  uk: 'GB',
  'great britain': 'GB',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
  canada: 'CA',
  ireland: 'IE',
  germany: 'DE',
  deutschland: 'DE',
  france: 'FR',
  spain: 'ES',
  italy: 'IT',
  netherlands: 'NL',
  'the netherlands': 'NL',
  switzerland: 'CH',
  sweden: 'SE',
  australia: 'AU',
  'new zealand': 'NZ',
  india: 'IN',
  singapore: 'SG',
  japan: 'JP',
  brazil: 'BR',
  mexico: 'MX',
};

/** ISO 3166 alpha-2 from a code or a common English name. */
export function normalizeCountry(value: string): Normalized<string> {
  const text = value.trim();
  if (/^[A-Za-z]{2}$/.test(text))
    return ok(text.toUpperCase() === 'UK' ? 'GB' : text.toUpperCase());
  const code = COUNTRY_NAMES[text.toLowerCase().replace(/\s+/g, ' ')];
  return code ? ok(code) : fail('country_invalid');
}
