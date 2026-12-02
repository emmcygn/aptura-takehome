import { Badge, type BadgeTone } from '@aptura/ui';

/** Shared bits for the sourcing pages. Ops only: these show people who never signed up. */

export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const KIND_LABELS: Record<string, string> = {
  conference_list: 'Conference',
  publication: 'Publication',
  referral: 'Referral',
  csv_upload: 'CSV',
  agent_run: 'Agent',
};

const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  new: { label: 'New', tone: 'neutral' },
  contacted: { label: 'Contacted', tone: 'info' },
  replied: { label: 'Replied', tone: 'info' },
  converted: { label: 'Converted', tone: 'success' },
  do_not_contact: { label: 'Do not contact', tone: 'danger' },
};

export function SourceChips({ sources }: { sources: readonly { kind: string; label: string }[] }) {
  return (
    <span className="flex min-w-0 flex-wrap gap-1">
      {sources.map((source) => (
        // Source labels are free text, so a long one wraps instead of widening the page.
        <Badge
          key={`${source.kind}:${source.label}`}
          tone="neutral"
          className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
        >
          {KIND_LABELS[source.kind] ?? source.kind}: {source.label}
        </Badge>
      ))}
    </span>
  );
}

export function ProspectStatus({ status }: { status: string }) {
  const meta = STATUS[status] ?? { label: status, tone: 'neutral' as const };
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export const RULE_LABELS: Record<string, string> = {
  exact_email: 'Same email',
  exact_linkedin: 'Same LinkedIn',
  exact_npi: 'Same NPI',
  exact_orcid: 'Same ORCID',
  exact_phone: 'Same phone',
  fuzzy_score: 'Fuzzy score',
  manual: 'Ops decision',
};

export const at = (value: string | null) =>
  value === null ? '—' : new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
