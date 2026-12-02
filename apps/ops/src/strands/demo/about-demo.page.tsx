import { Badge, Card, type BadgeTone } from '@aptura/ui';
import type { PageProps } from '../../pages';

type Kind = 'Real' | 'Sandbox' | 'Stubbed';

type Row = {
  name: string;
  kind: Kind;
  why: string;
  production: string;
};

const TONE: Record<Kind, BadgeTone> = { Real: 'success', Sandbox: 'info', Stubbed: 'warning' };

/** Every outside service the demo touches, and what each one is in production. */
const INTEGRATIONS: readonly Row[] = [
  {
    name: 'CV parsing (Claude)',
    kind: 'Real',
    why: 'Claude reads each CV you upload, so the profile it fills in is real.',
    production: 'Same. We keep Claude and add a human check on low-confidence fields.',
  },
  {
    name: 'Quality assessor (Claude)',
    kind: 'Real',
    why: 'Claude scores each answer against the rubric. Ops can read the rationale.',
    production:
      'Same. Claude suggests, ops decides: a person checks its scores against human labels and makes every call.',
  },
  {
    name: 'Email (Resend)',
    kind: 'Real',
    why: 'Real emails go out through Resend, but the demo redirects every one to a single inbox.',
    production: 'Same provider. Turn the redirect off and send from our own domain.',
  },
  {
    name: 'E-signature (DocuSign)',
    kind: 'Sandbox',
    why: 'Uses the DocuSign sandbox once keys are set. Until then it falls back to the on-site fake.',
    production: 'Buy: DocuSign production, same flow, with our legal templates.',
  },
  {
    name: 'Identity check (Stripe Identity)',
    kind: 'Sandbox',
    why: 'Uses Stripe Identity test mode once keys are set. Until then it falls back to the on-site fake.',
    production: 'Buy: Stripe Identity live mode. We store the result, never the documents.',
  },
  {
    name: 'Payouts (Trolley-shaped)',
    kind: 'Stubbed',
    why: 'A practice provider pays a made-up account. No real money moves.',
    production:
      'Buy: Trolley or Stripe Connect sends the money and holds the bank details. See docs/payouts.md.',
  },
  {
    name: 'Sourcing agent',
    kind: 'Stubbed',
    why: 'The button adds made-up rows. It does not search the web.',
    production: 'Build: an agent that searches public sources and pushes leads through intake.',
  },
  {
    name: 'Tax forms',
    kind: 'Stubbed',
    why: 'Nothing is collected or filed. The step is marked done.',
    production: 'Buy: a tax-form service such as Trolley, which collects and validates the forms.',
  },
  {
    name: 'NPI lookup',
    kind: 'Stubbed',
    why: 'Numbers are checked against a small made-up list, not the real registry.',
    production: 'Build: a thin client on the public NPPES registry, cached.',
  },
  {
    name: 'Outreach sequence sends',
    kind: 'Stubbed',
    why: 'Steps run on the demo clock and land in the redirect inbox, not with real prospects.',
    production: 'Build on Resend with suppressions, send caps per domain and review before send.',
  },
];

export default function AboutDemoPage(_props: PageProps) {
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <p className="max-w-3xl">
        Some parts of this demo are real and some are practice stand-ins. This table says which is
        which, why, and what we would use in production.
      </p>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] border-collapse text-left text-sm">
            <caption className="sr-only">Every integration in the demo</caption>
            <thead>
              <tr className="border-b border-line">
                <th scope="col" className="py-2 pr-4 font-semibold">
                  Integration
                </th>
                <th scope="col" className="py-2 pr-4 font-semibold">
                  Status
                </th>
                <th scope="col" className="py-2 pr-4 font-semibold">
                  Why
                </th>
                <th scope="col" className="py-2 font-semibold">
                  In production
                </th>
              </tr>
            </thead>
            <tbody>
              {INTEGRATIONS.map((row) => (
                <tr key={row.name} className="border-b border-line align-top last:border-0">
                  <th scope="row" className="py-3 pr-4 font-medium">
                    {row.name}
                  </th>
                  <td className="py-3 pr-4">
                    <Badge tone={TONE[row.kind]}>{row.kind}</Badge>
                  </td>
                  <td className="py-3 pr-4">{row.why}</td>
                  <td className="py-3">{row.production}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
