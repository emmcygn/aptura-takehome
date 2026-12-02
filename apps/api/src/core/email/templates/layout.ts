/*
 * One plain, on-brand layout for every email: the Aptura wordmark, a white card, black
 * text and one black button. Inline styles only, since mail apps drop <style> blocks.
 * Colours come from packages/ui/src/styles.css.
 */

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  /** Extra headers, such as RFC 8058 one-click unsubscribe for outreach. */
  headers?: Record<string, string>;
}

/** Made-up, like all demo data. A real sender needs its real postal address (CAN-SPAM). */
export const POSTAL_ADDRESS = 'Aptura, 1 Example Street, London EC1A 1AA, United Kingdom';

const INK = '#111111';
const MUTED = '#666666';
const LINE = '#e6e6e6';
const LOGO = '#222338';
const FONT = "-apple-system,'Segoe UI',Inter,Helvetica,Arial,sans-serif";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A paragraph of text, or a fact line `label: value`. Both escape their content. */
export type Block =
  | { kind: 'text'; text: string }
  | { kind: 'facts'; rows: readonly (readonly [string, string])[] }
  | { kind: 'quote'; text: string };

export interface Layout {
  subject: string;
  /** Short hidden preview line shown by mail apps. */
  preheader: string;
  greeting: string;
  blocks: readonly Block[];
  action: { label: string; url: string };
  /** Outreach only: adds the unsubscribe line and headers. */
  unsubscribeUrl?: string;
}

const paragraph = (inner: string) =>
  `<p style="margin:0 0 16px;font:15px/1.55 ${FONT};color:${INK}">${inner}</p>`;

function blockHtml(block: Block): string {
  if (block.kind === 'text') return paragraph(escapeHtml(block.text));
  if (block.kind === 'quote') {
    return `<blockquote style="margin:0 0 16px;padding:8px 14px;border-left:3px solid ${LINE};font:15px/1.55 ${FONT};color:${INK}">${escapeHtml(block.text)}</blockquote>`;
  }
  const rows = block.rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 16px 6px 0;font:14px/1.4 ${FONT};color:${MUTED};white-space:nowrap">${escapeHtml(label)}</td><td style="padding:6px 0;font:14px/1.4 ${FONT};color:${INK}">${escapeHtml(value)}</td></tr>`,
    )
    .join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;border-top:1px solid ${LINE};border-bottom:1px solid ${LINE};width:100%">${rows}</table>`;
}

function blockText(block: Block): string {
  if (block.kind === 'text') return block.text;
  if (block.kind === 'quote') return block.text.replace(/^/gm, '> ');
  return block.rows.map(([label, value]) => `${label}: ${value}`).join('\n');
}

export function render(layout: Layout): RenderedEmail {
  const footerText = [
    'Aptura connects experts with paid project work.',
    ...(layout.unsubscribeUrl === undefined
      ? []
      : [
          "You're getting this because a public source lists your expertise. We won't email you again if you unsubscribe:",
          layout.unsubscribeUrl,
        ]),
    POSTAL_ADDRESS,
  ];
  const text = [
    layout.greeting,
    ...layout.blocks.map(blockText),
    `${layout.action.label}: ${layout.action.url}`,
    '--',
    ...footerText,
  ].join('\n\n');

  const unsubscribe =
    layout.unsubscribeUrl === undefined
      ? ''
      : `<p style="margin:0 0 8px;font:12px/1.5 ${FONT};color:${MUTED}">You're getting this because a public source lists your expertise. <a href="${escapeHtml(layout.unsubscribeUrl)}" style="color:${MUTED};text-decoration:underline">Unsubscribe</a> and we won't email you again.</p>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(layout.subject)}</title></head><body style="margin:0;padding:0;background:#fafafa"><span style="display:none;max-height:0;overflow:hidden">${escapeHtml(layout.preheader)}</span><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td style="padding:0 4px 16px;font:600 20px/1 ${FONT};letter-spacing:-0.02em;color:${LOGO}">aptura</td></tr><tr><td style="background:#ffffff;border:1px solid ${LINE};border-radius:8px;padding:28px">${paragraph(escapeHtml(layout.greeting))}${layout.blocks.map(blockHtml).join('')}<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 0"><tr><td style="background:${INK};border-radius:6px"><a href="${escapeHtml(layout.action.url)}" style="display:inline-block;padding:11px 18px;font:600 14px/1 ${FONT};color:#ffffff;text-decoration:none">${escapeHtml(layout.action.label)}</a></td></tr></table></td></tr><tr><td style="padding:16px 4px 0">${`<p style="margin:0 0 8px;font:12px/1.5 ${FONT};color:${MUTED}">Aptura connects experts with paid project work.</p>`}${unsubscribe}<p style="margin:0;font:12px/1.5 ${FONT};color:${MUTED}">${escapeHtml(POSTAL_ADDRESS)}</p></td></tr></table></td></tr></table></body></html>`;

  return {
    subject: layout.subject,
    html,
    text,
    ...(layout.unsubscribeUrl === undefined
      ? {}
      : {
          headers: {
            'List-Unsubscribe': `<${layout.unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        }),
  };
}
