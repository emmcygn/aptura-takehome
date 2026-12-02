import { formatDate, formatPay } from '@aptura/ui';

export type RoleFields = {
  /** Unknown for a job that isn't on a project yet. */
  projectName?: string | null | undefined;
  roleTitle?: string | null | undefined;
  description?: string | null | undefined;
  domains?: readonly string[] | undefined;
  hoursPerWeek?: number | null | undefined;
  startsOn?: string | null | undefined;
  endsOn?: string | null | undefined;
  /** An agreed rate or a listing's range. */
  pay?: Parameters<typeof formatPay>[0] | undefined;
};

const day = (value: string) => formatDate(`${value}T00:00:00Z`, { timeZone: 'UTC' });

/** The role lines the email shows, in the same order, with missing ones left out. */
export function roleLines(role: RoleFields): [string, string][] {
  const lines: [string, string | null | undefined][] = [
    ['Role', role.roleTitle],
    ['Project', role.projectName],
    ['The work', role.description],
    ['Field', role.domains?.join(', ')],
    [
      'Time',
      role.hoursPerWeek === null || role.hoursPerWeek === undefined
        ? undefined
        : `About ${role.hoursPerWeek} hours a week`,
    ],
    ['Starts', role.startsOn ? day(role.startsOn) : undefined],
    ['Ends', role.endsOn ? day(role.endsOn) : undefined],
    ['Pay', role.pay ? formatPay(role.pay) : undefined],
  ];
  return lines.filter((line): line is [string, string] => !!line[1] && line[1].trim() !== '');
}

/** "About the role", as the expert will read it in the invite email. */
export function RoleSummary({ role, note }: { role: RoleFields; note?: string }) {
  const lines = roleLines(role);
  return (
    <section aria-label="About the role" className="rounded-lg border border-line bg-subtle p-4">
      <h3 className="text-label font-medium tracking-wide text-ink-muted uppercase">
        About the role
      </h3>
      {note && <p className="mt-1 text-sm text-ink-muted">{note}</p>}
      <dl className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[7rem_minmax(0,1fr)]">
        {lines.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-ink-muted">{label}</dt>
            <dd className="wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
