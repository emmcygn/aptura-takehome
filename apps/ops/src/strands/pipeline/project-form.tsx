import { Button, Card, Field, Form, Input, Textarea } from '@aptura/ui';
import { useId, useState } from 'react';

export type ProjectFormValues = {
  name: string;
  clientName: string;
  description: string | null;
  requiredSkills: string[];
  requiredDomains: string[];
  headcountTarget: number | null;
  targetPassRatePct: number | null;
  startsOn: string | null;
  endsOn: string | null;
};

/** Skills and fields are picked from the taxonomy, so a typo cannot reach the matching rules. */
function TermsInput({
  label,
  options,
  value,
  onChange,
  error,
}: {
  label: string;
  options: readonly string[];
  value: string[];
  onChange: (next: string[]) => void;
  error?: string | undefined;
}) {
  const list = useId();
  const [draft, setDraft] = useState('');
  const known = new Map(options.map((option) => [option.toLowerCase(), option.toLowerCase()]));
  const add = () => {
    const term = known.get(draft.trim().toLowerCase());
    if (term === undefined || value.includes(term)) return;
    onChange([...value, term]);
    setDraft('');
  };
  return (
    <Field label={label} hint="Pick from the list, then press Add." error={error} optional>
      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          <Input
            list={list}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                add();
              }
            }}
          />
          <datalist id={list}>
            {options.map((option) => (
              <option key={option} value={option} />
            ))}
          </datalist>
          <Button type="button" onClick={add}>
            Add
          </Button>
        </div>
        {value.length > 0 && (
          <ul className="flex flex-wrap gap-2" aria-label={`${label} chosen`}>
            {value.map((term) => (
              <li key={term}>
                <Button
                  type="button"
                  aria-label={`Remove ${term}`}
                  onClick={() => onChange(value.filter((other) => other !== term))}
                >
                  {term} ×
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Field>
  );
}

export function ProjectForm({
  initial,
  skillOptions,
  domainOptions,
  submitLabel,
  extra,
  onSave,
}: {
  initial: ProjectFormValues | null;
  skillOptions: readonly string[];
  domainOptions: readonly string[];
  submitLabel: string;
  /** Extra fields shown above the buttons, such as the starting status. */
  extra?: React.ReactNode;
  /** Returns an error message to show, or null when it was saved. */
  onSave: (values: ProjectFormValues) => Promise<string | null>;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [client, setClient] = useState(initial?.clientName ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [skills, setSkills] = useState(initial?.requiredSkills ?? []);
  const [domains, setDomains] = useState(initial?.requiredDomains ?? []);
  const [headcount, setHeadcount] = useState(String(initial?.headcountTarget ?? ''));
  const [targetPassRate, setTargetPassRate] = useState(String(initial?.targetPassRatePct ?? ''));
  const [startsOn, setStartsOn] = useState(initial?.startsOn ?? '');
  const [endsOn, setEndsOn] = useState(initial?.endsOn ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);

  async function submit() {
    setFailure(null);
    const found: Record<string, string> = {};
    if (name.trim() === '') found.name = 'Enter a name.';
    if (client.trim() === '') found.clientName = 'Enter the client.';
    const count = headcount.trim() === '' ? null : Number(headcount);
    if (count !== null && (!Number.isInteger(count) || count < 1)) {
      found.headcount = 'Use a whole number, 1 or more.';
    }
    const passRate = targetPassRate.trim() === '' ? null : Number(targetPassRate);
    if (passRate !== null && (!Number.isInteger(passRate) || passRate < 1 || passRate > 100)) {
      found.targetPassRate = 'Use a whole percentage from 1 to 100.';
    }
    if (startsOn !== '' && endsOn !== '' && endsOn < startsOn) {
      found.endsOn = 'The end date cannot be before the start date.';
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const message = await onSave({
      name: name.trim(),
      clientName: client.trim(),
      description: description.trim() === '' ? null : description.trim(),
      requiredSkills: skills,
      requiredDomains: domains,
      headcountTarget: count,
      targetPassRatePct: passRate,
      startsOn: startsOn === '' ? null : startsOn,
      endsOn: endsOn === '' ? null : endsOn,
    });
    if (message !== null) setFailure(message);
  }

  return (
    <Form onSubmit={submit} className="flex flex-col gap-6" noValidate>
      <Card>
        <div className="flex flex-col gap-4">
          <Field
            label="Project name"
            required
            hint="Use a codename. Experts see this name before they sign anything, so leave out the client and anything not yet public."
            error={errors.name}
          >
            <Input value={name} maxLength={160} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Client" required error={errors.clientName}>
            <Input value={client} maxLength={160} onChange={(e) => setClient(e.target.value)} />
          </Field>
          <Field label="Description" optional>
            <Textarea
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <TermsInput
            label="Skills needed"
            options={skillOptions}
            value={skills}
            onChange={setSkills}
          />
          <TermsInput
            label="Fields (domains)"
            options={domainOptions}
            value={domains}
            onChange={setDomains}
          />
          <Field label="People needed" error={errors.headcount} optional>
            <Input
              inputMode="numeric"
              value={headcount}
              onChange={(e) => setHeadcount(e.target.value)}
            />
          </Field>
          <Field
            label="Target test pass rate (%)"
            hint="Experts see this as “About N in 100 pass”."
            error={errors.targetPassRate}
            optional
          >
            <Input
              inputMode="numeric"
              value={targetPassRate}
              onChange={(e) => setTargetPassRate(e.target.value)}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Starts" optional>
              <Input type="date" value={startsOn} onChange={(e) => setStartsOn(e.target.value)} />
            </Field>
            <Field label="Ends" error={errors.endsOn} optional>
              <Input type="date" value={endsOn} onChange={(e) => setEndsOn(e.target.value)} />
            </Field>
          </div>
          {extra}
        </div>
      </Card>
      {failure !== null && (
        <p role="alert" className="font-medium text-danger">
          {failure}
        </p>
      )}
      <div>
        <Button type="submit" variant="primary" loadingLabel="Saving…">
          {submitLabel}
        </Button>
      </div>
    </Form>
  );
}
