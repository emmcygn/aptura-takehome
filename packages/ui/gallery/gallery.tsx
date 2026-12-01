import {
  AppShell,
  Badge,
  BADGE_TONES,
  Button,
  ButtonLink,
  Card,
  CardSkeleton,
  Checkbox,
  ConfirmDialog,
  DataTable,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  FilePicker,
  Form,
  formatDate,
  formatPay,
  IconButton,
  Input,
  Loading,
  PageHeader,
  RadioGroup,
  Select,
  StatusBadge,
  StepProgress,
  Tabs,
  Textarea,
  TextLink,
  Timeline,
  Tooltip,
  UiProvider,
  useToast,
  type DataTableColumn,
  type Density,
  type JobPay,
  type OfferPay,
  type SortState,
  type StatusBadgeProps,
} from '@aptura/ui';
import { Bell, Briefcase, FolderOpen, Inbox, Users } from 'lucide-react';
import { useState } from 'react';
import { DeclineDialog, type SavedDecline } from './decline-dialog.js';

// All names and numbers here are made up.
type Status = StatusBadgeProps['status'];

const STATUSES: Record<Status, true> = {
  draft: true,
  submitted: true,
  in_assessment: true,
  passed: true,
  declined: true,
  offered: true,
  onboarding: true,
  ready: true,
  staffed: true,
  withdrawn: true,
};
const statuses = Object.keys(STATUSES) as Status[];

const NOW = '2026-12-01T12:00:00Z';
const TIME_ZONE = 'Europe/London';

const LISTING_PAY_EXAMPLES: { label: string; pay: JobPay | null }[] = [
  {
    label: 'Hourly rate',
    pay: { currency: 'GBP', minMinor: 4_500, maxMinor: 4_500, rateUnit: 'hour' },
  },
  {
    label: 'Case rate range',
    pay: { currency: 'KWD', minMinor: 12_500_500, maxMinor: 20_000_000, rateUnit: 'case' },
  },
  {
    label: 'Minimum task rate',
    pay: { currency: 'GBP', minMinor: 12_050, maxMinor: null, rateUnit: 'task' },
  },
  {
    label: 'Maximum hourly rate',
    pay: { currency: 'GBP', minMinor: null, maxMinor: 6_050, rateUnit: 'hour' },
  },
  { label: 'No advertised rate', pay: null },
];

const OFFER_PAY_EXAMPLES: { label: string; pay: OfferPay }[] = [
  { label: 'Hourly', pay: { currency: 'GBP', rateMinor: 4_500, rateUnit: 'hour' } },
  { label: 'Daily', pay: { currency: 'GBP', rateMinor: 36_000, rateUnit: 'day' } },
  { label: 'Task', pay: { currency: 'JPY', rateMinor: 7_500, rateUnit: 'task' } },
  { label: 'Case', pay: { currency: 'USD', rateMinor: 175_000, rateUnit: 'case' } },
  { label: 'Fixed fee', pay: { currency: 'GBP', rateMinor: 500_000, rateUnit: 'fixed' } },
];

type Applicant = {
  id: string;
  name: string;
  role: string;
  status: Status;
  score: number | null;
  applied: string;
};

const applicants: Applicant[] = [
  {
    id: '1',
    name: 'Amara Okafor',
    role: 'UK Doctor, SNOMED CT coding',
    status: 'in_assessment',
    score: 91,
    applied: '2026-11-28',
  },
  {
    id: '2',
    name: 'Daniel Reyes',
    role: 'Investment Banking Research Contributor',
    status: 'submitted',
    score: null,
    applied: '2026-11-30',
  },
  {
    id: '3',
    name: 'Mei Tanaka',
    role: 'Chest CT Radiologist',
    status: 'offered',
    score: 88,
    applied: '2026-11-12',
  },
  {
    id: '4',
    name: 'Christopher Featherstonehaugh-Montgomery',
    role: 'Audit and Internal Controls',
    status: 'declined',
    score: 42,
    applied: '2026-11-02',
  },
];

const columns: DataTableColumn<Applicant>[] = [
  { id: 'name', header: 'Name', cell: (row) => row.name, sortable: true },
  { id: 'role', header: 'Role', cell: (row) => row.role },
  {
    id: 'status',
    header: 'Status',
    cell: (row) => <StatusBadge status={row.status} audience="ops" />,
  },
  {
    id: 'score',
    header: 'Score',
    cell: (row) => row.score ?? 'Not scored',
    sortable: true,
    align: 'right',
    noWrap: true,
  },
  {
    id: 'applied',
    header: 'Applied',
    noWrap: true,
    cell: (row) => formatDate(row.applied, { timeZone: TIME_ZONE }),
  },
];

function TableSection() {
  const toast = useToast();
  const [sort, setSort] = useState<SortState | null>({ columnId: 'name', direction: 'asc' });
  const [page, setPage] = useState(1);
  const [declining, setDeclining] = useState<Applicant | null>(null);
  const [decline, setDecline] = useState<SavedDecline | null>(null);
  const [showOpsDecline, setShowOpsDecline] = useState(false);
  const declineView = showOpsDecline ? 'Ops view' : 'Expert view';
  const [removing, setRemoving] = useState<Applicant | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const shared = {
    label: 'Applicants',
    columns,
    getRowId: (row: Applicant) => row.id,
    getRowLabel: (row: Applicant) => row.name,
  };

  return (
    <>
      <Tabs
        label="Table states"
        items={[
          {
            value: 'rows',
            label: 'With rows',
            count: 53,
            content: (
              <DataTable
                {...shared}
                rows={applicants}
                getRowHref={(row) => `#applicant-${row.id}`}
                rowActions={(row) => [
                  { label: 'Review', href: `#review-${row.id}` },
                  { label: 'Contract', href: `#contract-${row.id}`, disabled: true },
                  { label: 'Decline', tone: 'danger', onSelect: () => setDeclining(row) },
                  { label: 'Remove', tone: 'danger', onSelect: () => setRemoving(row) },
                ]}
                sort={sort}
                onSortChange={setSort}
                pagination={{ page, pageSize: 20, totalRows: 53, onPageChange: setPage }}
              />
            ),
          },
          {
            value: 'refreshing',
            label: 'Refreshing',
            content: (
              <div className="flex flex-col gap-stack">
                <Button onClick={() => setRefreshing(!refreshing)}>
                  {refreshing ? 'Stop refreshing' : 'Start refreshing'}
                </Button>
                <DataTable
                  {...shared}
                  rows={applicants}
                  status={refreshing ? 'loading' : 'ready'}
                />
              </div>
            ),
          },
          {
            value: 'loading',
            label: 'Loading',
            content: <DataTable {...shared} rows={[]} status="loading" />,
          },
          {
            value: 'empty',
            label: 'Empty',
            content: (
              <DataTable
                {...shared}
                rows={[]}
                empty={{ title: 'No applicants match', description: 'Try clearing a filter.' }}
              />
            ),
          },
          {
            value: 'error',
            label: 'Error',
            content: (
              <DataTable
                {...shared}
                rows={[]}
                status="error"
                error={{ message: 'We could not load the applicants.', onRetry: () => {} }}
              />
            ),
          },
        ]}
      />
      {declining && (
        <DeclineDialog
          key={declining.id}
          person={declining}
          onClose={() => setDeclining(null)}
          onSaved={(saved) => {
            setShowOpsDecline(false);
            setDecline(saved);
          }}
        />
      )}
      {decline && (
        <div className="flex flex-col items-start gap-2">
          <Button onClick={() => setShowOpsDecline(!showOpsDecline)}>
            {showOpsDecline ? 'Show expert view' : 'Show ops view'}
          </Button>
          <section
            aria-label={declineView}
            className="w-full rounded-lg border border-line bg-canvas p-card"
          >
            <h3 className="font-medium">{declineView}</h3>
            <p>
              {showOpsDecline
                ? `${decline.person.name} was declined.`
                : `${decline.person.name}, your application was declined.`}
            </p>
            <p className="wrap-anywhere whitespace-pre-wrap">{decline.reason}</p>
            {showOpsDecline && (
              <>
                <p className="font-medium">Private note</p>
                <p className="wrap-anywhere whitespace-pre-wrap">
                  {decline.note || 'No note added.'}
                </p>
              </>
            )}
          </section>
        </div>
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? 'applicant'}?`}
        description="They will leave this list. Their history will stay."
        confirmLabel="Remove"
        tone="danger"
        reason={{ label: 'Reason', hint: 'Only the ops team can see this.', required: true }}
        onConfirm={async () => {
          await new Promise((resolve) => setTimeout(resolve, 800));
          toast({ title: 'Applicant removed' });
        }}
      />
    </>
  );
}

type FormErrors = { name?: string; email?: string; pay?: string; ownWork?: string };

function FormSection() {
  const toast = useToast();
  const [files, setFiles] = useState<File[]>([]);
  const [pay, setPay] = useState<'hour' | 'task' | 'case' | null>(null);
  // Starts with two errors, so the gallery shows what they look like.
  const [errors, setErrors] = useState<FormErrors>({
    email: 'Enter an email address, like name@example.com',
    ownWork: 'Confirm this to continue',
  });

  return (
    <Card title="Form" description="Fields marked * are required.">
      <Form
        id="details"
        onReset={() => {
          setPay(null);
          setErrors({});
        }}
        onSubmit={async (data) => {
          const email = String(data.get('email'));
          const found: FormErrors = {
            name: data.get('name') ? undefined : 'Enter your full name',
            email: /^\S+@\S+\.\S+$/.test(email)
              ? undefined
              : 'Enter an email address, like name@example.com',
            pay: pay ? undefined : 'Choose how you would like to be paid',
            ownWork: data.get('ownWork') ? undefined : 'Confirm this to continue',
          };
          setErrors(found);
          if (Object.values(found).some(Boolean)) return;
          await new Promise((resolve) => setTimeout(resolve, 1500));
          // Stands in for an error that only the server can find.
          if (email.startsWith('taken@')) {
            setErrors({ email: 'This email already has an account' });
            return;
          }
          toast({ title: 'Details saved', description: 'You can change them at any time.' });
        }}
      >
        <Field label="Full name" required hint="As it appears on your ID" error={errors.name}>
          <Input name="name" autoComplete="name" />
        </Field>
        <Field label="Email" required error={errors.email}>
          <Input name="email" type="email" defaultValue="amara@" />
        </Field>
        <Field label="Country">
          <Select
            defaultValue=""
            placeholder="Choose a country"
            options={[
              { value: 'GB', label: 'United Kingdom' },
              { value: 'IN', label: 'India' },
            ]}
          />
        </Field>
        <Field label="About your experience" optional>
          <Textarea name="experience" />
        </Field>
        <Field label="CV" hint="PDF or Word, up to 10 MB">
          <FilePicker
            name="cv"
            files={files}
            onFilesChange={setFiles}
            accept=".pdf,.docx"
            multiple
          />
        </Field>
        <RadioGroup
          label="How would you like to be paid?"
          required
          error={errors.pay}
          value={pay}
          onValueChange={setPay}
          options={[
            { value: 'hour', label: 'Per hour', hint: 'Paid weekly' },
            { value: 'task', label: 'Per task' },
            { value: 'case', label: 'Per case' },
          ]}
        />
        <Checkbox
          name="ownWork"
          label="All my work will be my own"
          error={errors.ownWork}
          required
        />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loadingLabel="Saving…">
            Save details
          </Button>
          <Button type="reset">Clear</Button>
        </div>
      </Form>
    </Card>
  );
}

function ProgressSection() {
  return (
    <div className="grid gap-stack xl:grid-cols-2">
      <Card title="Steps">
        <StepProgress
          label="Application steps"
          steps={[
            {
              id: '1',
              title: 'Case study',
              state: 'passed',
              carriedOver: true,
              description: 'Passed on 3 Sep 2026. Valid until 3 Mar 2027.',
            },
            { id: '2', title: 'Skills test', state: 'waived' },
            { id: '3', title: 'Identity check', state: 'failed', description: 'Photo was blurry.' },
            {
              id: '4',
              title: 'Contract',
              state: 'available',
              timeEstimate: 'About 5 min',
              action: <Button variant="primary">Start</Button>,
            },
            { id: '5', title: 'Project test', state: 'in_progress', timeEstimate: 'About 15 min' },
            { id: '6', title: 'Project onboarding', state: 'locked' },
          ]}
        />
      </Card>
      <Card title="History">
        <Timeline
          label="Application history"
          now={NOW}
          timeZone={TIME_ZONE}
          entries={[
            {
              id: '3',
              actor: 'Priya Shah',
              action: 'asked for a new ID photo',
              at: '2026-12-01T11:20:00Z',
              details: 'The photo was too blurry to read the document number.',
            },
            {
              id: '2',
              actor: null,
              action: 'moved the application to In assessment',
              at: '2026-11-30T09:30:00Z',
            },
            {
              id: '1',
              actor: 'Amara Okafor',
              action: 'submitted an application',
              at: '2026-10-12T15:00:00Z',
            },
          ]}
        />
      </Card>
    </div>
  );
}

function OverlaySection() {
  const toast = useToast();
  const [open, setOpen] = useState(false);

  return (
    <Card title="Buttons and messages">
      <div className="flex flex-wrap gap-2">
        <Button variant="primary">Primary</Button>
        <Button>Secondary</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="danger">Danger</Button>
        <Button disabled>Disabled</Button>
        <Button variant="primary" loading loadingLabel="Saving…">
          Save
        </Button>
        <ButtonLink href="#jobs">Link button</ButtonLink>
        <Button onClick={() => setOpen(true)}>Open dialog</Button>
        <Button onClick={() => toast({ title: 'Role updated' })}>Show message</Button>
        <Button onClick={() => toast({ title: 'Could not save the role', tone: 'danger' })}>
          Show error message
        </Button>
        <Tooltip content="Only counts finished projects">
          <Button>Tooltip</Button>
        </Tooltip>
      </div>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Edit role"
        description="Experts see changes straight away."
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              Save
            </Button>
          </>
        }
      >
        <Field label="Title" required>
          <Input defaultValue="Chest CT Radiologist" />
        </Field>
      </Dialog>
    </Card>
  );
}

export function Gallery() {
  const [density, setDensity] = useState<Density>(
    window.location.search.includes('compact') ? 'compact' : 'comfortable',
  );
  const other = density === 'compact' ? 'comfortable' : 'compact';

  return (
    <UiProvider density={density}>
      <AppShell
        productName={density === 'compact' ? 'Ops back office' : 'Expert portal'}
        homeHref="#home"
        navItems={[
          { label: 'Jobs', href: '#jobs', icon: <Briefcase aria-hidden="true" />, active: true },
          {
            label: 'Applicants',
            href: '#applicants',
            icon: <Users aria-hidden="true" />,
            count: 12,
          },
          { label: 'Projects', href: '#projects', icon: <FolderOpen aria-hidden="true" /> },
        ]}
        userMenu={{
          name: 'Priya Shah',
          detail: 'priya@example.com',
          items: [
            { label: 'Profile', href: '#profile' },
            { label: 'Payments', href: '#payments', disabled: true },
            { label: 'Sign out', onSelect: () => {} },
          ],
        }}
        notifications={
          <IconButton label="Notifications">
            <Bell aria-hidden="true" />
          </IconButton>
        }
      >
        <PageHeader
          title="Clinical AI Expert"
          description={
            <>
              Review AI answers to clinical questions. <TextLink href="#more">Read more</TextLink>
            </>
          }
          back={{ label: 'All jobs', href: '#jobs' }}
          meta={
            <>
              <Badge tone="success">Open</Badge>
              <span>
                {formatPay({
                  currency: 'USD',
                  minMinor: 150_000,
                  maxMinor: 200_000,
                  rateUnit: 'case',
                })}
              </span>
            </>
          }
          actions={<Button onClick={() => setDensity(other)}>Switch to {other}</Button>}
        />
        <TableSection />
        <Card title="Pay">
          <div id="pay-examples" className="flex flex-col gap-4">
            {[
              { title: 'Listings', examples: LISTING_PAY_EXAMPLES },
              { title: 'Offers', examples: OFFER_PAY_EXAMPLES },
            ].map(({ title, examples }) => (
              <div key={title}>
                <h3 className="mb-2 font-semibold">{title}</h3>
                <dl className="flex flex-col gap-2">
                  {examples.map(({ label, pay }) => (
                    <div key={label} className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                      <dt className="text-ink-muted">{label}</dt>
                      <dd className="max-w-full tabular-nums wrap-anywhere">{formatPay(pay)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        </Card>
        <Card title="Badges">
          <div className="flex flex-col gap-4">
            {(['expert', 'ops'] as const).map((audience) => (
              <div key={audience} className="flex flex-wrap gap-2">
                {statuses.map((status) => (
                  <StatusBadge key={status} status={status} audience={audience} />
                ))}
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              {BADGE_TONES.map((tone) => (
                <Badge key={tone} tone={tone}>
                  {tone}
                </Badge>
              ))}
            </div>
          </div>
        </Card>
        <ProgressSection />
        <OverlaySection />
        <div className="grid gap-stack xl:grid-cols-2">
          <FormSection />
          <div className="flex flex-col gap-stack">
            <Card>
              <EmptyState
                icon={<Inbox />}
                title="No applications yet"
                description="Roles you apply for will appear here."
                action={<ButtonLink href="#jobs">Browse opportunities</ButtonLink>}
              />
            </Card>
            <Card>
              <ErrorState message="We could not load your projects." onRetry={() => {}} />
            </Card>
            <Loading label="Loading an example card">
              <CardSkeleton />
            </Loading>
          </div>
        </div>
      </AppShell>
    </UiProvider>
  );
}
