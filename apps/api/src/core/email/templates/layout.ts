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

/**
 * Made-up, like all demo data, and marked as a placeholder. A real sender needs its real
 * postal address (CAN-SPAM, PECR reg 23): set `POSTAL_ADDRESS`. Production outside the
 * approved demo refuses to start without it (C55, `packages/config/src/env.ts`).
 */
export const POSTAL_ADDRESS =
  'Aptura Ltd (placeholder), company no. TBC, 1 Example Street, London EC1A 1AA, United Kingdom';

/** Who an expert writes to. Made-up (`.example` never delivers); set the real inbox before launch. */
export const CONTACT_EMAIL = 'experts@aptura.example';

const INK = '#111111';
const MUTED = '#666666';
const LINE = '#e6e6e6';
const LOGO = '#222338';
const FONT = "-apple-system,'Segoe UI',Inter,Helvetica,Arial,sans-serif";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * A paragraph, a quote, or a list of facts `label: value`. Every one escapes its content. A fact
 * whose value is missing or blank is left out, and a facts block with nothing left is dropped,
 * so templates can pass optional details straight through.
 */
export type Block =
  | { kind: 'text'; text: string }
  | {
      kind: 'facts';
      /** A short heading over the facts, such as "About the role". */
      title?: string;
      rows: readonly (readonly [string, string | null | undefined])[];
    }
  | { kind: 'quote'; text: string };

/**
 * Every email says what happened, what to do next, gives one button with a link to copy if the
 * button doesn't work, and who to contact. The plain-text version says the same, in order.
 */
export interface Layout {
  subject: string;
  /** Short hidden preview line shown by mail apps. */
  preheader: string;
  greeting: string;
  /** What happened, in one sentence. Shown large, first. */
  headline: string;
  blocks: readonly Block[];
  /** What to do next, in one or two sentences, just above the button. */
  next: string;
  action: { label: string; url: string };
  /** Outreach only: adds the unsubscribe line and headers. */
  unsubscribeUrl?: string;
  /** A practice line under the headline, e.g. "no real money moved" (C50). */
  practice?: string;
}

/** What an expert can switch off from the email itself (C23): the topic's own link. */
export interface TopicUnsubscribe {
  url: string;
  /** Plain words for the topic, e.g. "new project invitations". */
  label: string;
}

type FactRow = readonly [string, string];

function presentRows(block: Extract<Block, { kind: 'facts' }>): FactRow[] {
  return block.rows.filter(
    (row): row is FactRow => typeof row[1] === 'string' && row[1].trim() !== '',
  );
}

function presentBlocks(blocks: readonly Block[]): Block[] {
  return blocks.filter((block) => block.kind !== 'facts' || presentRows(block).length > 0);
}

const paragraph = (inner: string) =>
  `<p style="margin:0 0 16px;font:15px/1.55 ${FONT};color:${INK}">${inner}</p>`;

function blockHtml(block: Block): string {
  if (block.kind === 'text') return paragraph(escapeHtml(block.text));
  if (block.kind === 'quote') {
    return `<blockquote style="margin:0 0 16px;padding:8px 14px;border-left:3px solid ${LINE};font:15px/1.55 ${FONT};color:${INK}">${escapeHtml(block.text)}</blockquote>`;
  }
  const rows = presentRows(block)
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 16px 6px 0;font:14px/1.4 ${FONT};color:${MUTED};white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td><td style="padding:6px 0;font:14px/1.4 ${FONT};color:${INK}">${escapeHtml(value)}</td></tr>`,
    )
    .join('');
  const title =
    block.title === undefined
      ? ''
      : `<p style="margin:0 0 6px;font:600 12px/1.4 ${FONT};letter-spacing:0.04em;text-transform:uppercase;color:${MUTED}">${escapeHtml(block.title)}</p>`;
  return `${title}<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;border-top:1px solid ${LINE};border-bottom:1px solid ${LINE};width:100%">${rows}</table>`;
}

function blockText(block: Block): string {
  if (block.kind === 'text') return block.text;
  if (block.kind === 'quote') return block.text.replace(/^/gm, '> ');
  const rows = presentRows(block).map(([label, value]) => `${label}: ${value}`);
  return [...(block.title === undefined ? [] : [block.title.toUpperCase()]), ...rows].join('\n');
}

const contactText = `Questions? Email ${CONTACT_EMAIL} and a person on the Aptura team will reply.`;

/**
 * The site that serves `/brand/aptura-mark.png` (the expert site). Set only while one email
 * renders, so templates need no extra argument. When unset, the origin of the email's own
 * action link is used (both sites serve `/brand/`).
 */
let brandOrigin: string | undefined;
/** Set only while one email renders, like `brandOrigin`. */
let topicUnsubscribe: TopicUnsubscribe | undefined;
let postalAddress: string | undefined;

export interface RenderContext {
  brandOrigin?: string | undefined;
  /** For an expert email with an optional topic: the link that turns that topic off. */
  topicUnsubscribe?: TopicUnsubscribe | undefined;
  /** `POSTAL_ADDRESS` from the env; the marked placeholder when unset. */
  postalAddress?: string | undefined;
}

export function withRenderContext<T>(context: RenderContext, run: () => T): T {
  const previous = { brandOrigin, topicUnsubscribe, postalAddress };
  brandOrigin = context.brandOrigin === undefined ? undefined : new URL(context.brandOrigin).origin;
  topicUnsubscribe = context.topicUnsubscribe;
  postalAddress = context.postalAddress;
  try {
    return run();
  } finally {
    ({ brandOrigin, topicUnsubscribe, postalAddress } = previous);
  }
}

export function withBrandOrigin<T>(origin: string | undefined, run: () => T): T {
  return withRenderContext({ brandOrigin: origin }, run);
}

/** The logo (when we know where it is hosted) beside the name. Alt text and the name are the fallback. */
function headerHtml(actionUrl: string): string {
  const origin = brandOrigin ?? new URL(actionUrl).origin;
  const logo = `<img src="${escapeHtml(`${origin}/brand/aptura-mark.png`)}" width="28" height="28" alt="Aptura" style="display:inline-block;vertical-align:middle;border:0;border-radius:6px;margin:0 8px 0 0">`;
  return `${logo}<span style="vertical-align:middle">aptura</span>`;
}

export function render(layout: Layout): RenderedEmail {
  const blocks = presentBlocks(layout.blocks);
  const address = postalAddress ?? POSTAL_ADDRESS;
  // Outreach has its own wording; an expert email with a topic gets the topic's link.
  const topic = layout.unsubscribeUrl === undefined ? topicUnsubscribe : undefined;
  const unsubscribeUrl = layout.unsubscribeUrl ?? topic?.url;
  const footerText = [
    'Aptura: reliable AI for finance, healthcare and law, shaped by experts.',
    ...(layout.unsubscribeUrl === undefined
      ? []
      : [
          "You're getting this because a public source lists your expertise. We won't email you again if you unsubscribe:",
          layout.unsubscribeUrl,
        ]),
    ...(topic === undefined
      ? []
      : [
          `You're getting this because you have an Aptura expert account. To stop ${topic.label}, unsubscribe:`,
          topic.url,
        ]),
    address,
  ];
  const text = [
    layout.greeting,
    layout.headline,
    ...(layout.practice === undefined ? [] : [layout.practice]),
    ...blocks.map(blockText),
    `What to do next: ${layout.next}`,
    `${layout.action.label}: ${layout.action.url}`,
    contactText,
    '--',
    ...footerText,
  ].join('\n\n');

  const url = escapeHtml(layout.action.url);
  const button = `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 12px"><tr><td style="background:${INK};border-radius:6px"><a href="${url}" style="display:inline-block;padding:12px 20px;font:600 15px/1 ${FONT};color:#ffffff;text-decoration:none">${escapeHtml(layout.action.label)}</a></td></tr></table>`;
  const fallback = `<p style="margin:0 0 20px;font:12px/1.5 ${FONT};color:${MUTED}">Button not working? Copy this link into your browser:<br><a href="${url}" style="color:${MUTED};word-break:break-all">${url}</a></p>`;
  const nextHtml = `<p style="margin:8px 0 12px;padding-top:16px;border-top:1px solid ${LINE};font:15px/1.55 ${FONT};color:${INK}"><strong>What to do next:</strong> ${escapeHtml(layout.next)}</p>`;
  const contact = `<p style="margin:0;font:13px/1.5 ${FONT};color:${MUTED}">Questions? Email <a href="mailto:${CONTACT_EMAIL}" style="color:${INK}">${CONTACT_EMAIL}</a> and a person on the Aptura team will reply.</p>`;
  const headline = `<h1 style="margin:0 0 16px;font:600 22px/1.3 ${FONT};letter-spacing:-0.01em;color:${INK}">${escapeHtml(layout.headline)}</h1>`;
  const unsubscribe =
    layout.unsubscribeUrl !== undefined
      ? `<p style="margin:0 0 8px;font:12px/1.5 ${FONT};color:${MUTED}">You're getting this because a public source lists your expertise. <a href="${escapeHtml(layout.unsubscribeUrl)}" style="color:${MUTED};text-decoration:underline">Unsubscribe</a> and we won't email you again.</p>`
      : topic !== undefined
        ? `<p style="margin:0 0 8px;font:12px/1.5 ${FONT};color:${MUTED}">You're getting this because you have an Aptura expert account. <a href="${escapeHtml(topic.url)}" style="color:${MUTED};text-decoration:underline">Unsubscribe from ${escapeHtml(topic.label)}</a>.</p>`
        : '';
  const practice =
    layout.practice === undefined
      ? ''
      : `<p style="margin:0 0 16px;padding:8px 12px;border:1px solid ${LINE};border-radius:6px;font:600 14px/1.5 ${FONT};color:${INK}">${escapeHtml(layout.practice)}</p>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(layout.subject)}</title></head><body style="margin:0;padding:0;background:#fafafa"><span style="display:none;max-height:0;overflow:hidden">${escapeHtml(layout.preheader)}</span><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td style="padding:0 4px 16px;font:600 20px/1 ${FONT};letter-spacing:-0.02em;color:${LOGO}">${headerHtml(layout.action.url)}</td></tr><tr><td style="background:#ffffff;border:1px solid ${LINE};border-top:4px solid ${LOGO};border-radius:8px;padding:28px">${paragraph(escapeHtml(layout.greeting))}${headline}${practice}${blocks.map(blockHtml).join('')}${nextHtml}${button}${fallback}${contact}</td></tr><tr><td style="padding:16px 4px 0">${`<p style="margin:0 0 8px;font:12px/1.5 ${FONT};color:${MUTED}">Aptura: reliable AI for finance, healthcare and law, shaped by experts.</p>`}${unsubscribe}<p style="margin:0;font:12px/1.5 ${FONT};color:${MUTED}">${escapeHtml(address)}</p></td></tr></table></td></tr></table></body></html>`;

  return {
    subject: layout.subject,
    html,
    text,
    ...(unsubscribeUrl === undefined
      ? {}
      : {
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        }),
  };
}
