import { formatAmount, formatPay } from '@aptura/domain';
import { RATE_UNITS } from '@aptura/db';
import { z } from 'zod';
import { render, withRenderContext, type RenderContext, type RenderedEmail } from './layout.js';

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

/**
 * What the work is, for any email that asks an expert onto a project. Every field is optional;
 * the email leaves out a line whose value is missing.
 */
const role = {
  roleTitle: title.optional(),
  roleSummary: z.string().trim().min(1).max(400).optional(),
  domains: z.array(z.string().trim().min(1).max(60)).max(6).optional(),
  hoursPerWeek: z.number().int().min(1).max(168).optional(),
  startsOn: date.optional(),
  endsOn: date.optional(),
};
type Role = {
  roleTitle?: string | undefined;
  roleSummary?: string | undefined;
  domains?: readonly string[] | undefined;
  hoursPerWeek?: number | undefined;
  startsOn?: string | undefined;
  endsOn?: string | undefined;
};

function roleFacts(v: Role & { projectName: string; pay?: z.output<typeof pay> | undefined }) {
  return {
    kind: 'facts' as const,
    title: 'About the role',
    rows: [
      ['Role', v.roleTitle],
      ['Project', v.projectName],
      ['The work', v.roleSummary],
      ['Field', v.domains?.join(', ')],
      ['Time', v.hoursPerWeek === undefined ? undefined : `About ${v.hoursPerWeek} hours a week`],
      ['Starts', v.startsOn === undefined ? undefined : longDate(v.startsOn)],
      ['Ends', v.endsOn === undefined ? undefined : longDate(v.endsOn)],
      ['Pay', v.pay === undefined ? undefined : formatPay(v.pay)],
    ] as const,
  };
}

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
        headline: `Your expertise${v.headline === undefined ? '' : ` as ${v.headline}`} is exactly what our clients are asking for.`,
        blocks: [
          {
            kind: 'text',
            text: 'Aptura builds reliable AI for finance, healthcare and law, and senior experts shape and evaluate it. Your judgment is what makes the model better. Pick projects that fit your week, work remotely, and skip the long interview loop.',
          },
          {
            kind: 'facts',
            title: 'How it works',
            rows: [
              ['1. Join', 'Create your expert profile in about ten minutes.'],
              ['2. Match', 'We match you to projects in your field.'],
              ['3. Get paid', "Paid per hour or per task. You'll see the rate before you start."],
            ],
          },
        ],
        next: 'Create your profile with the button below. It is free, and you can say no to any project.',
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
      headline: 'Your Aptura account is ready.',
      blocks: [
        {
          kind: 'text',
          text: 'We match experts to projects that shape and evaluate AI in their field, by skills, fields and past work. The more your profile says, the better the match.',
        },
        {
          kind: 'facts',
          title: 'Your profile needs',
          rows: [
            ['CV', 'Upload it and we fill in most of the rest.'],
            ['Skills', 'The methods and tools you know well.'],
            ['Fields', 'The areas you have worked in.'],
          ],
        },
      ],
      next: 'Finish your profile. It takes about ten minutes, and you will start seeing matched projects straight after.',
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
        headline: v.passed
          ? `Well done: you passed the assessment for ${v.jobTitle}.`
          : `Your assessment for ${v.jobTitle} has been marked.`,
        blocks: [
          {
            kind: 'text',
            text: v.passed
              ? 'Your application now moves on to review by the Aptura team. We usually reply within a few working days.'
              : 'Thank you for taking it. This time the result was below what the project needs, so we will not take this application further. If another job uses the same assessment, this result may count for that job too. If you think it was marked wrongly, reply to this email and a person will review it.',
          },
          {
            kind: 'facts',
            rows: [['Score', v.scorePercent === undefined ? undefined : `${v.scorePercent} / 100`]],
          },
        ],
        next: v.passed
          ? 'Nothing for now. Your application page shows where it is and anything we need from you.'
          : 'See the details on your application page, and keep an eye out for other jobs that fit.',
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
        headline: `You have an offer to join ${v.projectName}.`,
        blocks: [
          {
            kind: 'text',
            text: "We'd like you on this project. The offer sets out the role and the pay, and comes with a contract to sign.",
          },
          {
            kind: 'facts',
            rows: [
              ['Role', v.jobTitle],
              ['Project', v.projectName],
              ['Pay', formatPay(v.pay)],
              ['Reply by', v.respondBy === undefined ? undefined : longDate(v.respondBy)],
            ],
          },
        ],
        next: `Review the offer and sign the contract${v.respondBy === undefined ? '' : ` by ${longDate(v.respondBy)}`}. If something in it doesn't work for you, tell us before you sign.`,
        action: { label: 'Review offer and contract', url: v.offerUrl },
      }),
  ),

  /** A reminder from ops to an expert whose application has not moved (the stuck board). */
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
        headline: `Your application for ${v.jobTitle} is waiting on one step.`,
        blocks: [
          { kind: 'text', text: v.message },
          {
            kind: 'text',
            text: 'We are holding your place, but we can only move you on once this is done.',
          },
        ],
        next: 'It usually takes a few minutes. Use the button below to pick up where you left off.',
        action: { label: v.actionLabel, url: v.actionUrl },
      }),
  ),

  /** A real project call record; experts can open it, join it, or add it to their calendar. */
  'expert.call_invite': define(
    z.object({
      firstName: name,
      projectName: title,
      title,
      whenText: z.string().trim().min(1).max(160),
      joinUrl: link.optional(),
      callUrl: link,
      googleCalendarUrl: link,
    }),
    (v) =>
      render({
        subject: `${v.title} — ${v.projectName}`,
        preheader: `${v.whenText}. Add the call to your calendar.`,
        greeting: `Hi ${v.firstName},`,
        headline: `You're invited to ${v.title}.`,
        blocks: [
          {
            kind: 'facts',
            rows: [
              ['Project', v.projectName],
              ['When', v.whenText],
              ['Join', v.joinUrl ?? 'Link to follow'],
            ],
          },
          {
            kind: 'text',
            text: `Add it to Google Calendar: ${v.googleCalendarUrl}`,
          },
        ],
        next:
          v.joinUrl === undefined
            ? 'The joining link will appear on your Home page when it is ready.'
            : 'Open your Home page at the scheduled time to join.',
        action: { label: 'View call', url: v.callUrl },
      }),
  ),

  /**
   * An invitation to a specific project, with its pay and what the work is. With
   * `pastProjectName` it is written for someone who has worked with us before.
   */
  'project.invited': define(
    z.object({
      firstName: name,
      projectName: title,
      pay,
      message: z.string().trim().min(1).max(500).optional(),
      expiresOn: date,
      inviteUrl: link,
      pastProjectName: title.optional(),
      ...role,
    }),
    (v) =>
      render({
        subject: `You're invited to ${v.projectName}`,
        preheader: `${formatPay(v.pay)}. Reply by ${longDate(v.expiresOn)}.`,
        greeting: `Hi ${v.firstName},`,
        headline:
          v.pastProjectName === undefined
            ? `We'd like you on ${v.projectName}.`
            : `Thanks again for your work on ${v.pastProjectName}. We'd like you on ${v.projectName}.`,
        blocks: [
          ...(v.message === undefined ? [] : [{ kind: 'quote' as const, text: v.message }]),
          roleFacts(v),
        ],
        next: `Accept or decline by ${longDate(v.expiresOn)}. Accepting shows you the full terms before anything is final.`,
        action: { label: 'Accept or decline', url: v.inviteUrl },
      }),
  ),

  /**
   * Bringing back an expert who worked with us before: Bring back and the quality re-staff
   * list. Names the past project, says thanks and why they fit, and stays short.
   */
  'expert.reactivation': define(
    z.object({
      firstName: name,
      projectName: title,
      pastProjectName: title.optional(),
      pay: pay.optional(),
      inviteUrl: link,
      /** Why they fit, in a few words each, such as "Clinical trials" or a quality rating. */
      fitReasons: z.array(z.string().trim().min(1).max(160)).max(3).optional(),
      ...role,
    }),
    (v) =>
      render({
        subject:
          v.pastProjectName === undefined
            ? 'A new project matches your past work'
            : `After ${v.pastProjectName}: a new project for you`,
        preheader: `${v.projectName} is looking for people like you.`,
        greeting: `Hi ${v.firstName},`,
        headline:
          v.pastProjectName === undefined
            ? `Thanks for your work with us. ${v.projectName} needs what you do.`
            : `Thank you for your work on ${v.pastProjectName}. We'd love you back for ${v.projectName}.`,
        blocks: [
          {
            kind: 'text',
            text:
              v.fitReasons === undefined || v.fitReasons.length === 0
                ? "It needs the same skills you brought last time, and we'd rather work with someone we know does it well."
                : `Why you: ${v.fitReasons.join('; ')}.`,
          },
          roleFacts(v),
        ],
        next: 'Have a look and tell us if you are in. You have already been through onboarding with us, so it is quicker this time.',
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
      /** Set while payouts use the practice provider (C50): says no real money moved. */
      practice: z.boolean().optional(),
    }),
    (v) =>
      render({
        ...(v.practice === true
          ? {
              practice:
                'Demo only: this is a practice payout. No real money moved, and nothing will arrive in your bank.',
            }
          : {}),
        subject: `You've been paid ${formatAmount(v.amountMinor, v.currency)}`,
        preheader: `Invoice ${v.invoiceNumber} is paid.`,
        greeting: `Hi ${v.firstName},`,
        headline: `We've paid you ${formatAmount(v.amountMinor, v.currency)} for your approved work.`,
        blocks: [
          {
            kind: 'text',
            text: 'Thank you for your work. The money is on its way to the bank details you gave us; it can take a few working days to arrive.',
          },
          {
            kind: 'facts',
            rows: [
              ['Amount', formatAmount(v.amountMinor, v.currency)],
              ['Invoice', v.invoiceNumber],
            ],
          },
        ],
        next: 'Nothing to do. Keep the invoice for your records; if the money hasn’t arrived in five working days, tell us.',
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

/**
 * `brandOrigin` is the expert site's origin, where the logo image is hosted. `context`
 * adds the topic unsubscribe link and the configured postal address.
 */
export function renderTemplate(
  template: string,
  vars: unknown,
  brandOrigin?: string,
  context: Omit<RenderContext, 'brandOrigin'> = {},
): RenderedEmail {
  const parsed = parseTemplateVars(template, vars);
  const entry = TEMPLATES[template as TemplateKey] as unknown as {
    build: (vars: Record<string, unknown>) => RenderedEmail;
  };
  return withRenderContext({ ...context, brandOrigin }, () => entry.build(parsed));
}
