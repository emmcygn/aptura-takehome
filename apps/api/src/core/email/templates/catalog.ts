import { formatAmount, formatPay } from '@aptura/domain';
import { RATE_UNITS } from '@aptura/db';
import { z } from 'zod';
import { render, type RenderedEmail } from './layout.js';

/*
 * Every email Aptura sends. Each template has a vars schema (checked when the email is
 * queued and again when it's sent) and a render function. To add one: add an entry here,
 * a sample in `samples.ts`, and a rendering test runs for it automatically.
 */

const name = z.string().trim().min(1).max(80);
const title = z.string().trim().min(1).max(160);
const link = z
  .url()
  .max(2000)
  .refine((value) => /^https?:\/\//.test(value), 'must be an HTTP or HTTPS link');
const date = z.iso.date();
const pay = z.object({
  rateMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rateUnit: z.enum(RATE_UNITS),
});

const longDate = (value: string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${value}T00:00:00Z`),
  );

function define<S extends z.ZodType, Vars extends z.output<S>>(
  vars: S,
  build: (vars: Vars) => RenderedEmail,
) {
  return { vars, build };
}

export const TEMPLATES = {
  /** First-touch outreach to a sourced prospect. The only template with unsubscribe. */
  'outreach.first_touch': define(
    z.object({
      firstName: name,
      headline: z.string().trim().min(1).max(160).optional(),
      inviteUrl: link,
      unsubscribeUrl: link,
    }),
    (v) =>
      render({
        subject: `${v.firstName}, paid expert work that fits your background`,
        preheader: 'Short, paid review projects for people with your expertise.',
        greeting: `Hi ${v.firstName},`,
        blocks: [
          {
            kind: 'text',
            text: `We found your work${v.headline === undefined ? '' : ` as ${v.headline}`} and think you'd be a strong fit for Aptura's paid expert projects.`,
          },
          {
            kind: 'text',
            text: 'Projects are short and remote, and pay is agreed before you start. Joining takes about ten minutes.',
          },
        ],
        action: { label: 'See projects and join', url: v.inviteUrl },
        unsubscribeUrl: v.unsubscribeUrl,
      }),
  ),

  /** Sent once an expert's account exists. */
  'expert.welcome': define(z.object({ firstName: name, profileUrl: link }), (v) =>
    render({
      subject: 'Welcome to Aptura',
      preheader: 'Finish your profile so we can match you to projects.',
      greeting: `Welcome, ${v.firstName}.`,
      blocks: [
        {
          kind: 'text',
          text: 'Your account is ready. Add your CV and skills, and we will match you to paid projects that need them.',
        },
      ],
      action: { label: 'Finish your profile', url: v.profileUrl },
    }),
  ),

  /** The result of the assessment on an application. */
  'assessment.result': define(
    z.object({
      firstName: name,
      jobTitle: title,
      passed: z.boolean(),
      scorePercent: z.number().int().min(0).max(100).optional(),
      applicationUrl: link,
    }),
    (v) =>
      render({
        subject: v.passed
          ? `You passed the assessment for ${v.jobTitle}`
          : `Your assessment result for ${v.jobTitle}`,
        preheader: v.passed ? 'Your application moves to the next step.' : 'Your result is ready.',
        greeting: `Hi ${v.firstName},`,
        blocks: [
          {
            kind: 'text',
            text: v.passed
              ? 'Good news: you passed. Your application moves on to review, and we will be in touch about next steps.'
              : 'Thank you for taking the assessment. This time the result was below what the project needs, so we will not take this application further.',
          },
          ...(v.scorePercent === undefined
            ? []
            : [{ kind: 'facts' as const, rows: [['Score', `${v.scorePercent} / 100`]] as const }]),
        ],
        action: { label: 'View your application', url: v.applicationUrl },
      }),
  ),

  /** An offer with its contract to sign. */
  'offer.sent': define(
    z.object({
      firstName: name,
      jobTitle: title,
      projectName: title,
      pay,
      respondBy: date.optional(),
      offerUrl: link,
    }),
    (v) =>
      render({
        subject: `Your offer for ${v.jobTitle}`,
        preheader: 'Review the terms and sign the contract to start.',
        greeting: `Hi ${v.firstName},`,
        blocks: [
          {
            kind: 'text',
            text: "We'd like you to join this project. Review the offer, then sign the contract to confirm.",
          },
          {
            kind: 'facts',
            rows: [
              ['Role', v.jobTitle],
              ['Project', v.projectName],
              ['Pay', formatPay(v.pay)],
              ...(v.respondBy === undefined ? [] : [['Reply by', longDate(v.respondBy)] as const]),
            ],
          },
        ],
        action: { label: 'Review offer and contract', url: v.offerUrl },
      }),
  ),

  /** A reminder from ops to an expert whose application has not moved. */
  'expert.nudge': define(
    z.object({
      firstName: name,
      jobTitle: title,
      message: z.string().trim().min(1).max(300),
      actionLabel: z.string().trim().min(1).max(60),
      actionUrl: link,
    }),
    (v) =>
      render({
        subject: `A reminder about ${v.jobTitle}`,
        preheader: v.message,
        greeting: `Hi ${v.firstName},`,
        blocks: [
          { kind: 'text', text: v.message },
          { kind: 'text', text: 'It only takes a few minutes, and we are here if you need help.' },
        ],
        action: { label: v.actionLabel, url: v.actionUrl },
      }),
  ),

  /** An invitation to a specific project, with its pay. */
  'project.invited': define(
    z.object({
      firstName: name,
      projectName: title,
      pay,
      message: z.string().trim().min(1).max(500).optional(),
      expiresOn: date,
      inviteUrl: link,
    }),
    (v) =>
      render({
        subject: `You're invited to ${v.projectName}`,
        preheader: `${formatPay(v.pay)}. Reply by ${longDate(v.expiresOn)}.`,
        greeting: `Hi ${v.firstName},`,
        blocks: [
          { kind: 'text', text: `We'd like you on ${v.projectName}.` },
          ...(v.message === undefined ? [] : [{ kind: 'quote' as const, text: v.message }]),
          {
            kind: 'facts',
            rows: [
              ['Pay', formatPay(v.pay)],
              ['Reply by', longDate(v.expiresOn)],
            ],
          },
        ],
        action: { label: 'Accept or decline', url: v.inviteUrl },
      }),
  ),

  /** Bringing back an expert who worked with us before. */
  'expert.reactivation': define(
    z.object({
      firstName: name,
      projectName: title,
      pastProjectName: title.optional(),
      pay: pay.optional(),
      inviteUrl: link,
    }),
    (v) =>
      render({
        subject: 'A new project matches your past work',
        preheader: `${v.projectName} is looking for people like you.`,
        greeting: `Hi ${v.firstName},`,
        blocks: [
          {
            kind: 'text',
            text:
              v.pastProjectName === undefined
                ? `A new project, ${v.projectName}, matches the work you've done with us.`
                : `Your work on ${v.pastProjectName} stood out, and a new project, ${v.projectName}, needs the same skills.`,
          },
          ...(v.pay === undefined
            ? []
            : [{ kind: 'facts' as const, rows: [['Pay', formatPay(v.pay)]] as const }]),
        ],
        action: { label: 'See the project', url: v.inviteUrl },
      }),
  ),

  /** Approved work has been paid out. */
  'payout.sent': define(
    z.object({
      firstName: name,
      amountMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      currency: z.string().regex(/^[A-Z]{3}$/),
      invoiceNumber: z.string().regex(/^[A-Z0-9-]{1,40}$/),
      invoiceUrl: link,
    }),
    (v) =>
      render({
        subject: `You've been paid ${formatAmount(v.amountMinor, v.currency)}`,
        preheader: `Invoice ${v.invoiceNumber} is paid.`,
        greeting: `Hi ${v.firstName},`,
        blocks: [
          {
            kind: 'text',
            text: 'Your approved work has been paid. It can take a few working days to reach your account.',
          },
          {
            kind: 'facts',
            rows: [
              ['Amount', formatAmount(v.amountMinor, v.currency)],
              ['Self-billing invoice', v.invoiceNumber],
            ],
          },
        ],
        action: { label: 'View invoice', url: v.invoiceUrl },
      }),
  ),
} as const;

export type TemplateKey = keyof typeof TEMPLATES;
export type TemplateVars<K extends TemplateKey> = z.input<(typeof TEMPLATES)[K]['vars']>;

export const TEMPLATE_KEYS = Object.keys(TEMPLATES) as TemplateKey[];

export function isTemplateKey(value: string): value is TemplateKey {
  return Object.hasOwn(TEMPLATES, value);
}

export class TemplateVarsError extends Error {
  constructor(template: string, fields: readonly string[]) {
    // Names fields only, never their values.
    super(`Invalid vars for email template ${template}: ${fields.join(', ') || '(root)'}`);
    this.name = 'TemplateVarsError';
  }
}

/** Checks vars and returns the parsed copy that is saved and rendered. */
export function parseTemplateVars(template: string, vars: unknown): Record<string, unknown> {
  if (!isTemplateKey(template)) throw new TemplateVarsError(template, ['template']);
  const parsed = TEMPLATES[template].vars.safeParse(vars);
  if (!parsed.success) {
    throw new TemplateVarsError(
      template,
      parsed.error.issues.map((issue) => issue.path.join('.')),
    );
  }
  return parsed.data as Record<string, unknown>;
}

export function renderTemplate(template: string, vars: unknown): RenderedEmail {
  const parsed = parseTemplateVars(template, vars);
  const entry = TEMPLATES[template as TemplateKey] as unknown as {
    build: (vars: Record<string, unknown>) => RenderedEmail;
  };
  return entry.build(parsed);
}
