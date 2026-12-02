import { z } from 'zod';
import { POSTAL_ADDRESS } from '../templates.js';

/*
 * The email template builder's content model. Ops builds an email from a fixed
 * set of blocks; there is no free-form HTML. The server validates the blocks,
 * refuses anything that looks like markup, and renders the HTML and plain text
 * itself. `{{variables}}` come from one fixed list and stay in the saved HTML;
 * `fillHtml` puts the escaped values in at send time.
 */

/** Every merge variable a builder template may use. Anything else is refused. */
export const MERGE_VARIABLES = [
  'firstName',
  'fullName',
  'headline',
  'projectName',
  'inviteLink',
  'unsubscribeLink',
  'sourceLabel',
] as const;
export type MergeVariable = (typeof MERGE_VARIABLES)[number];
export type MergeValues = Readonly<Record<MergeVariable, string>>;

/** Link-valued variables, the only variables allowed as a whole button URL. */
const LINK_VARIABLES = new Set<string>(['inviteLink', 'unsubscribeLink']);

const text = (max: number) => z.string().trim().min(1).max(max);
const url = z.string().trim().min(1).max(500);

export const blockSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('heading'), text: text(150) }),
  z.strictObject({ kind: z.literal('text'), text: text(2000) }),
  z.strictObject({ kind: z.literal('button'), label: text(60), url }),
  z.strictObject({ kind: z.literal('divider') }),
  z.strictObject({ kind: z.literal('image'), url, alt: text(150) }),
  z.strictObject({ kind: z.literal('footer') }),
]);
export type Block = z.infer<typeof blockSchema>;
export const blocksSchema = z.array(blockSchema).min(1).max(30);
export const BLOCK_KINDS = ['heading', 'text', 'button', 'divider', 'image', 'footer'] as const;

/** Fixed reasons, so the editor can say exactly what to fix. */
export type TemplateProblem = {
  /** The block's index, or null for the subject or the whole template. */
  block: number | null;
  reason:
    | 'unknown_variable'
    | 'markup_not_allowed'
    | 'bad_url'
    | 'footer_required'
    | 'footer_last'
    | 'project_variable_needs_project';
  detail?: string;
};

const VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** A tag, comment or doctype; `<` followed by a letter, `/`, `!` or `?`. */
const MARKUP = /<\s*[a-z/!?]/i;
/** Event-handler attributes and script URLs, even outside a tag. */
const SCRIPTY = /\bon[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i;

export function variablesIn(value: string): string[] {
  return [...value.matchAll(VARIABLE)].map((match) => match[1] ?? '');
}

/** Only absolute http(s) URLs with no credentials. */
export function safeUrl(value: string, { https = false } = {}): boolean {
  const parsed = URL.parse(value);
  if (parsed === null) return false;
  if (https ? parsed.protocol !== 'https:' : !['http:', 'https:'].includes(parsed.protocol)) {
    return false;
  }
  return parsed.username === '' && parsed.password === '';
}

function textFields(block: Block): string[] {
  switch (block.kind) {
    case 'heading':
    case 'text':
      return [block.text];
    case 'button':
      return [block.label, block.url];
    case 'image':
      return [block.alt, block.url];
    default:
      return [];
  }
}

/** Every problem with a subject and its blocks. Empty means the template can be saved. */
export function validateTemplate(
  subject: string,
  blocks: readonly Block[],
  options: { hasProject?: boolean } = {},
): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  const check = (value: string, block: number | null) => {
    if (MARKUP.test(value) || SCRIPTY.test(value))
      problems.push({ block, reason: 'markup_not_allowed' });
    for (const name of variablesIn(value)) {
      if (!(MERGE_VARIABLES as readonly string[]).includes(name)) {
        problems.push({ block, reason: 'unknown_variable', detail: name });
      } else if (name === 'projectName' && options.hasProject === false) {
        problems.push({ block, reason: 'project_variable_needs_project', detail: name });
      }
    }
  };
  check(subject, null);
  blocks.forEach((block, index) => {
    for (const value of textFields(block)) check(value, index);
    if (block.kind === 'button') {
      const whole = /^\{\{\s*([A-Za-z]+)\s*\}\}$/.exec(block.url)?.[1];
      if (whole === undefined ? !safeUrl(block.url) : !LINK_VARIABLES.has(whole)) {
        problems.push({ block: index, reason: 'bad_url' });
      }
    }
    if (
      block.kind === 'image' &&
      (!safeUrl(block.url, { https: true }) || block.url.includes('{{'))
    ) {
      problems.push({ block: index, reason: 'bad_url' });
    }
  });
  const footers = blocks.flatMap((block, index) => (block.kind === 'footer' ? [index] : []));
  if (footers.length !== 1) problems.push({ block: null, reason: 'footer_required' });
  else if (footers[0] !== blocks.length - 1) {
    problems.push({ block: footers[0] ?? null, reason: 'footer_last' });
  }
  return problems;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const INK = '#111111';
const MUTED = '#666666';
const LINE = '#e6e6e6';
const FONT = "-apple-system,'Segoe UI',Inter,Helvetica,Arial,sans-serif";

/** Escapes the authored text but leaves `{{variable}}` tokens for `fillHtml`. */
const html = (value: string) => escapeHtml(value).replace(/\n/g, '<br>');

function blockHtml(block: Block): string {
  switch (block.kind) {
    case 'heading':
      return `<h2 style="margin:0 0 16px;font:600 20px/1.3 ${FONT};color:${INK}">${html(block.text)}</h2>`;
    case 'text':
      return `<p style="margin:0 0 16px;font:15px/1.55 ${FONT};color:${INK}">${html(block.text)}</p>`;
    case 'button':
      return `<p style="margin:8px 0 24px"><a href="${escapeHtml(block.url)}" style="display:inline-block;background:${INK};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;font:600 15px/1 ${FONT}">${html(block.label)}</a></p>`;
    case 'divider':
      return `<hr style="border:0;border-top:1px solid ${LINE};margin:8px 0 24px">`;
    case 'image':
      return `<p style="margin:0 0 16px"><img src="${escapeHtml(block.url)}" alt="${escapeHtml(block.alt)}" width="520" style="display:block;max-width:100%;height:auto;border:0"></p>`;
    case 'footer':
      return `<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid ${LINE};font:12px/1.5 ${FONT};color:${MUTED}">Aptura Expert Network · ${escapeHtml(POSTAL_ADDRESS)}<br>We found your professional details in {{sourceLabel}}.<br><a href="{{unsubscribeLink}}" style="color:${MUTED}">Unsubscribe</a> and we will not email you again.</p>`;
  }
}

function blockText(block: Block): string {
  switch (block.kind) {
    case 'heading':
    case 'text':
      return block.text;
    case 'button':
      return `${block.label}: ${block.url}`;
    case 'divider':
      return '---';
    case 'image':
      return `[${block.alt}]`;
    case 'footer':
      return [
        '--',
        `Aptura Expert Network · ${POSTAL_ADDRESS}`,
        'We found your professional details in {{sourceLabel}}.',
        'Unsubscribe and we will not email you again: {{unsubscribeLink}}',
      ].join('\n');
  }
}

/** The saved HTML and plain text, with `{{variables}}` still in place. Call after validating. */
export function renderBlocks(blocks: readonly Block[]): { html: string; text: string } {
  const body = blocks.map(blockHtml).join('\n');
  return {
    html: `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#f6f6f6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid ${LINE};border-radius:8px"><tr><td style="padding:32px 28px">\n${body}\n</td></tr></table></td></tr></table></body></html>`,
    text: blocks.map(blockText).join('\n\n'),
  };
}

/** Puts escaped values in place of `{{variables}}`, in one pass, so a value can't add more. */
export function fillHtml(template: string, values: MergeValues): string {
  return template.replace(VARIABLE, (_, name: string) =>
    escapeHtml((values as Record<string, string>)[name] ?? ''),
  );
}

export function fillText(template: string, values: MergeValues): string {
  return template.replace(
    VARIABLE,
    (_, name: string) => (values as Record<string, string>)[name] ?? '',
  );
}

export const SAMPLE_VALUES: MergeValues = {
  firstName: 'Lena',
  fullName: 'Dr. Lena Ortiz',
  headline: 'Medical oncologist, Riverside Oncology Institute',
  projectName: 'Oncology trial protocol review',
  inviteLink: 'https://experts.example.com/sign-up?invite=PREVIEW',
  unsubscribeLink: 'https://experts.example.com/unsubscribe?token=PREVIEW',
  sourceLabel: 'Conference speakers 2026',
};
