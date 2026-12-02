import { outreachTemplates, type Tx } from '@aptura/db';
import { and, desc, eq } from 'drizzle-orm';

/**
 * The baseline outreach copy. A change ships as a new version, so every
 * enrollment keeps the exact copy it was sent. Plain text with `{{variables}}`.
 */
export const BASELINE_TEMPLATES = [
  {
    key: 'outreach.first_touch',
    version: 1,
    subject: '{{first_name}}, paid expert review work that fits your background',
    body: [
      'Hi {{first_name}},',
      '',
      'I run expert sourcing at Aptura. We match clinicians and researchers with short, paid review projects, and your work ({{headline}}) stood out to us.',
      '',
      'If you are open to it, create your expert profile here. It takes about five minutes:',
      '{{invite_url}}',
      '',
      'Not interested? Unsubscribe and we will not email you again:',
      '{{unsubscribe_url}}',
      '',
      'Aptura Expert Network · {{postal_address}}',
      'We found your professional details in {{source_label}}. How we use them: {{privacy_url}}',
    ].join('\n'),
  },
] as const;

export const TEMPLATE_KEYS = ['outreach.first_touch'] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

/** Made-up, clearly a demo address (CAN-SPAM wants a postal address in every email). */
export const POSTAL_ADDRESS = '100 Example Street, Suite 0, Springfield, EX 00000';

export async function ensureBaselineTemplates(tx: Tx): Promise<void> {
  await tx
    .insert(outreachTemplates)
    .values(BASELINE_TEMPLATES.map((template) => ({ ...template })))
    .onConflictDoNothing();
}

export async function latestTemplate(tx: Tx, key: TemplateKey) {
  await ensureBaselineTemplates(tx);
  const [row] = await tx
    .select()
    .from(outreachTemplates)
    .where(eq(outreachTemplates.key, key))
    .orderBy(desc(outreachTemplates.version))
    .limit(1);
  if (row === undefined) throw new Error('outreach template missing');
  return row;
}

export async function templateVersion(tx: Tx, key: string, version: number) {
  const [row] = await tx
    .select()
    .from(outreachTemplates)
    .where(and(eq(outreachTemplates.key, key), eq(outreachTemplates.version, version)));
  return row;
}

/** Replaces `{{name}}` with the value; an unknown variable renders empty. */
export function renderText(body: string, vars: Readonly<Record<string, string>>): string {
  return body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, name: string) => vars[name] ?? '');
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Paragraphs from blank lines; bare http(s) URLs become links. */
export function renderHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map(
      (block) =>
        `<p>${escapeHtml(block)
          .replace(/https?:\/\/[^\s<]+/g, (url) => `<a href="${url}">${url}</a>`)
          .replace(/\n/g, '<br>')}</p>`,
    )
    .join('\n');
}

export function firstName(displayName: string): string {
  const words = displayName
    .replace(/^(dr|prof|mr|mrs|ms|mx)\.?\s+/i, '')
    .split(/\s+/)
    .filter(Boolean);
  return words[0] ?? 'there';
}
