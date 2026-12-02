import {
  COMPANY,
  COMPANY_LINE,
  CONTACT_EMAIL,
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  DATA_REQUEST_HREF,
  PRIVACY_EMAIL,
} from '@aptura/domain';
import { useEffect, type ReactNode } from 'react';
import { LegalFooter } from './legal-footer.js';
import { TextLink } from './link.js';

export const LEGAL_PAGE_NAMES = [
  'privacy',
  'terms',
  'cookies',
  'accessibility',
  'company',
  'your-data',
] as const;
export type LegalPageName = (typeof LEGAL_PAGE_NAMES)[number];

const mailClass = 'rounded-sm text-info underline underline-offset-2 hover:decoration-2';
// A plain anchor: a router link must not handle a `mailto:` address.
const mail = (address: string) => (
  <a href={`mailto:${address}`} className={mailClass}>
    {address}
  </a>
);

function Section({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <section id={id} className="flex flex-col gap-2">
      <h2 className="font-heading text-xl">{title}</h2>
      {children}
    </section>
  );
}

function List({ items }: { items: readonly ReactNode[] }) {
  return (
    <ul className="list-disc space-y-1 pl-5">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

const privacy = (
  <>
    <p>
      Version {CURRENT_PRIVACY_VERSION}. This explains what Aptura does with the details you give us
      as an expert, and what you can ask us to do. It describes how the product works today.
    </p>
    <Section title="Who we are">
      <p>
        {COMPANY_LINE}. Questions about your data: {mail(PRIVACY_EMAIL)}.
      </p>
    </Section>
    <Section title="What we collect and why">
      <List
        items={[
          'Your name, email and password (stored as a hash) to run your account.',
          'Your CV, phone number, legal name and availability, so we can judge and match you to projects.',
          'Your answers to quizzes and assessments, and the results, so we can check your skills.',
          'An identity check (photo of your ID and a selfie), taken by our provider, so clients can rely on who you are.',
          'Your signed agreements and, when you set it up, the details we need to pay you.',
          'Messages we send you about your account, applications, offers and reminders.',
        ]}
      />
    </Section>
    <Section title="Who sees it and where it goes">
      <List
        items={[
          'Anthropic reads the text of your CV to suggest profile entries. It runs on servers in the United States. Please remove photos, dates of birth and health details before you upload.',
          'Amazon Web Services (region us-east-1, United States) stores the data.',
          'Resend sends our emails.',
          'Stripe Identity runs the ID check. DocuSign runs contract signing. In this demo both are test (sandbox) services.',
          'Aptura staff see your record to review applications and run projects.',
        ]}
      />
    </Section>
    <Section title="Decisions about you">
      <p>
        Quizzes are marked automatically against fixed answers. We rank experts for projects using
        your profile and results. A person can review any result or ranking on request: write to{' '}
        {mail(CONTACT_EMAIL)}.
      </p>
    </Section>
    <Section title="How long we keep it">
      <List
        items={[
          'A passed ID check can be reused for up to 730 days, so you are not asked again within that time.',
          'Other records stay while your account is open. Records we must keep, such as signed agreements and payment records, can stay after you leave.',
          'A final retention schedule is part of the solicitor review.',
        ]}
      />
    </Section>
    <Section title="Your rights" id="your-rights">
      <p>
        You can ask to see your data, correct it, export it, or have it erased. The erasure tool
        removes personal data from your profile and files and closes your account. See{' '}
        <TextLink href="/legal/your-data">Your data</TextLink> for how to ask. You can also complain
        to the Information Commissioner&rsquo;s Office (ico.org.uk).
      </p>
    </Section>
  </>
);

const terms = (
  <>
    <p>
      Version {CURRENT_TERMS_VERSION}. These are the rules for using the Aptura expert portal. They
      are not a contract for any project: each project has its own agreement that you sign
      separately.
    </p>
    <Section title="Your account">
      <List
        items={[
          'Give true details and keep your password private.',
          'You must be 18 or over.',
          'One account per person.',
        ]}
      />
    </Section>
    <Section title="Using the portal">
      <List
        items={[
          'Do the quizzes and assessments yourself, without help, and do not copy or share the questions.',
          'Do not upload anything you have no right to share, or anything unlawful.',
          'We may pause or close an account that breaks these rules or puts others at risk.',
        ]}
      />
    </Section>
    <Section title="Applications and offers">
      <p>
        Applying or passing a quiz does not guarantee work. An offer binds you only once you accept
        it and sign its agreement.
      </p>
    </Section>
    <Section title="Changes and contact">
      <p>
        If we change these terms we will ask you to read and agree again. Contact:{' '}
        {mail(CONTACT_EMAIL)}.
      </p>
    </Section>
  </>
);

const cookies = (
  <>
    <p>We only use what the site needs to work. We do not use advertising or tracking cookies.</p>
    <Section title="What is stored on your device">
      <List
        items={[
          'A sign-in cookie that keeps you signed in. It is needed for the site to work, so there is nothing to switch off.',
          'A small setting in your browser that remembers which menu groups you opened. It never leaves your device.',
        ]}
      />
    </Section>
  </>
);

const accessibility = (
  <>
    <p>
      We want everyone to be able to use the Aptura portals. This statement follows the GOV.UK
      sample structure and is a first draft.
    </p>
    <Section title="How accessible this is">
      <p>
        We aim to meet WCAG 2.2 level AA. We have not had an independent audit. Our own checks cover
        keyboard use, screen readers and colour contrast.
      </p>
    </Section>
    <Section title="Known problems">
      <List
        items={[
          'Timed quizzes have no extra-time setting you can switch on yourself. Ask us for an adjustment and we will arrange one.',
          'Some links and buttons have a spoken name that does not start with the words you see, which can confuse voice control.',
          'Some explanations appear only in a tooltip.',
          'Agreement text in offers is shown as plain text, without paragraphs or lists.',
        ]}
      />
    </Section>
    <Section title="Tell us about a problem">
      <p>
        Email {mail(CONTACT_EMAIL)}. Tell us the page and what went wrong. If you cannot use a page,
        ask for the content another way.
      </p>
    </Section>
  </>
);

const company = (
  <>
    <p>These details are placeholders until the company information is confirmed.</p>
    <Section title="Company">
      <List
        items={[
          `Name: ${COMPANY.name}`,
          `Company number: ${COMPANY.number}`,
          `Registered office: ${COMPANY.office}`,
        ]}
      />
    </Section>
    <Section title="Contact">
      <List
        items={[
          <>Experts and general questions: {mail(CONTACT_EMAIL)}</>,
          <>Data requests and privacy: {mail(PRIVACY_EMAIL)}</>,
        ]}
      />
    </Section>
  </>
);

const yourData = (
  <>
    <p>You can ask us about the data we hold on you. We reply within one month.</p>
    <Section title="What you can ask for">
      <List
        items={[
          'A copy of your data (access and export).',
          'Corrections to anything wrong. You can also edit most details in your profile.',
          'Erasure: we remove your personal data and close your account. We keep only what the law needs us to keep.',
          'A person to review a quiz result or ranking.',
          'To object to how we use your data.',
        ]}
      />
    </Section>
    <Section title="How to ask">
      <p>
        Email {mail(PRIVACY_EMAIL)} from the address on your account, or{' '}
        <a href={DATA_REQUEST_HREF} className={mailClass}>
          start an email to us
        </a>
        . Say which of the above you want. We may ask you to confirm who you are first.
      </p>
      <p>
        More detail is in the <TextLink href="/legal/privacy#your-rights">privacy notice</TextLink>.
      </p>
    </Section>
  </>
);

const PAGES: Record<LegalPageName, { title: string; body: ReactNode }> = {
  privacy: { title: 'Privacy notice', body: privacy },
  terms: { title: 'Terms of use', body: terms },
  cookies: { title: 'Cookies', body: cookies },
  accessibility: { title: 'Accessibility statement', body: accessibility },
  company: { title: 'Company and contact', body: company },
  'your-data': { title: 'Your data', body: yourData },
};

/** A legal page, drafted but not yet reviewed. It works signed in or out, so it has no app shell. */
export function LegalPage({ name, homeHref }: { name: LegalPageName; homeHref: string }) {
  const { title, body } = PAGES[name];
  useEffect(() => {
    document.title = `${title} | Aptura`;
  }, [title]);
  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <main
        id="main-content"
        className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-stack px-4 pt-10 pb-12"
      >
        <p role="note" className="rounded-md border border-line p-3 font-medium">
          Draft: solicitor to review
        </p>
        <p>
          <TextLink href={homeHref}>Back to the portal</TextLink>
        </p>
        <h1 className="font-heading text-3xl">{title}</h1>
        {body}
      </main>
      <LegalFooter />
    </div>
  );
}
