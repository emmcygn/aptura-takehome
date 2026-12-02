// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const projectId = '0198b3c4-0000-7000-8000-000000000001';
const pastId = '0198b3c4-0000-7000-8000-000000000002';

function expert(over: Record<string, unknown>) {
  return {
    expertId: '0198b3c4-0000-7000-8000-000000000010',
    name: 'Liora Venn',
    lastProjectName: 'Clinical evidence review (Nov)',
    lastActiveAt: '2026-11-12T10:00:00.000Z',
    completedStints: 1,
    bestQuizScore: 97,
    tier: 'restaff_priority',
    qualityReviewId: null,
    matchCount: null,
    pendingInvite: false,
    idVerified: false,
    contactedAt: null,
    ...over,
  };
}

const experts = [
  expert({}),
  expert({
    expertId: '0198b3c4-0000-7000-8000-000000000011',
    name: 'Tamsin Vale',
    tier: 'eligible',
  }),
];

function open(respond: (path: string, input: unknown) => unknown = () => undefined) {
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    const custom = respond(path, input);
    if (custom !== undefined) return { data: custom };
    if (path === 'projects.opsList') {
      return {
        data: {
          projects: [
            { id: projectId, name: 'Oncology trial protocol review', status: 'active' },
            { id: pastId, name: 'Clinical evidence review (Nov)', status: 'completed' },
          ],
        },
      };
    }
    if (path === 'projects.dormant') return { data: { experts } };
    if (path === 'projects.reactivationReport') {
      return { data: { sent: 0, opened: 0, accepted: 0, reApplied: 0, rows: [] } };
    }
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/bring-back'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
}

it('shows each name once, with the checkbox in the Expert column', async () => {
  open();
  await screen.findByRole('checkbox', { name: 'Choose Liora Venn' });
  const table = screen.getByRole('table', { name: 'Past experts' });
  const headers = within(table)
    .getAllByRole('columnheader')
    .map((cell) => cell.textContent);
  expect(headers).not.toContain('Choose');
  expect(headers.filter((text) => text === 'Expert')).toHaveLength(1);
  expect(within(table).getAllByText('Liora Venn')).toHaveLength(1);
  // Screen readers still hear what the checkbox does.
  expect(within(table).getByRole('checkbox', { name: 'Choose Liora Venn' })).toBeInTheDocument();
});

it('links a quality badge to the review that set it, and leaves unlinked ones as plain badges', async () => {
  const reviewId = '0198b3c4-0000-7000-8000-000000000020';
  open((path) =>
    path === 'projects.dormant'
      ? { experts: [expert({ qualityReviewId: reviewId }), experts[1]] }
      : undefined,
  );
  const link = await screen.findByRole('link', {
    name: "Re-staff priority: open Liora Venn's quality review",
  });
  expect(link).toHaveAttribute('href', `/quality/reviews/${reviewId}`);
  expect(screen.getByText('Eligible').closest('a')).toBeNull();
});

const projectJobs = {
  project: {
    id: projectId,
    name: 'Oncology trial protocol review',
    description: 'Review phase II protocols.',
    requiredDomains: ['oncology'],
    startsOn: '2027-01-10',
    endsOn: null,
  },
  jobs: [
    {
      id: '0198b3c4-0000-7000-8000-000000000030',
      title: 'Unpaid listing',
      status: 'draft',
      rateMinMinor: null,
      rateMaxMinor: null,
      rateCurrency: null,
      rateUnit: null,
    },
    {
      id: '0198b3c4-0000-7000-8000-000000000031',
      title: 'Protocol reviewer',
      status: 'published',
      rateMinMinor: 12000,
      rateMaxMinor: 15000,
      rateCurrency: 'USD',
      rateUnit: 'task',
    },
  ],
};

it("fills the email's pay from the chosen project, marks what was changed, and sends it", async () => {
  let sent: unknown;
  open((path, input) => {
    if (path === 'projects.opsGet') return projectJobs;
    if (path === 'projects.reactivate') {
      sent = input;
      return { outcomes: [] };
    }
    return undefined;
  });
  await screen.findByRole('checkbox', { name: 'Choose Liora Venn' });
  expect(screen.getByLabelText('Rate')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Bring them back to'), { target: { value: projectId } });

  await waitFor(() => expect(screen.getByLabelText('Rate')).toHaveValue('120'));
  expect(screen.getByLabelText('Currency')).toHaveValue('USD');
  expect(screen.getByLabelText('Per')).toHaveValue('task');
  expect(screen.getAllByText('From the project')).toHaveLength(3);
  expect(screen.getAllByText('From the project')[0]?.closest('[data-tone]')).toHaveAttribute(
    'data-tone',
    'info',
  );

  fireEvent.change(screen.getByLabelText('Rate'), { target: { value: '140' } });
  const changed = screen.getByText('Changed (project: 120)');
  expect(changed.closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
  expect(screen.getAllByText('From the project')).toHaveLength(2);

  fireEvent.click(screen.getByRole('button', { name: "Use the project's pay" }));
  expect(screen.getByLabelText('Rate')).toHaveValue('120');

  // The role as the email describes it, with the missing end date left out.
  const role = within(screen.getByRole('region', { name: 'About the role' }));
  expect(role.getByText('Protocol reviewer')).toBeVisible();
  expect(role.getByText('Review phase II protocols.')).toBeVisible();
  expect(role.getByText('oncology')).toBeVisible();
  expect(role.getByText('US$120 per task')).toBeVisible();
  expect(role.queryByText('Ends')).not.toBeInTheDocument();

  fireEvent.click(await screen.findByRole('checkbox', { name: 'Choose Liora Venn' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send bring-back email' }));
  // A count preview comes first; nothing is sent until ops confirms.
  expect(await screen.findByText(/1 will get the bring-back email/)).toBeInTheDocument();
  expect(sent).toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() =>
    expect(sent).toMatchObject({
      projectId,
      pay: { rateMinor: 12000, currency: 'USD', rateUnit: 'task' },
    }),
  );
});

it('narrows the list by quality, projects done and quiz score, and sorts by a column', async () => {
  open((path) =>
    path === 'projects.dormant'
      ? {
          experts: [
            expert({ name: 'Liora Venn', completedStints: 3, bestQuizScore: 97 }),
            expert({
              expertId: '0198b3c4-0000-7000-8000-000000000011',
              name: 'Tamsin Vale',
              tier: 'eligible',
              completedStints: 1,
              bestQuizScore: 90,
            }),
            expert({
              expertId: '0198b3c4-0000-7000-8000-000000000012',
              name: 'Bria Lorne',
              tier: 'needs_review',
              completedStints: 2,
              bestQuizScore: 86,
            }),
            expert({
              expertId: '0198b3c4-0000-7000-8000-000000000013',
              name: 'Mirela Stone',
              tier: null,
              completedStints: 4,
              bestQuizScore: 94,
            }),
          ],
        }
      : undefined,
  );
  await screen.findByRole('checkbox', { name: 'Choose Liora Venn' });
  const shown = () =>
    within(screen.getByRole('table', { name: 'Past experts' }))
      .getAllByRole('checkbox')
      .map((box) => box.getAttribute('aria-label'));
  expect(screen.getByText(/Showing 4 of 4/)).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: /Projects done/ })).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Quality at least'), { target: { value: 'eligible' } });
  expect(shown()).toEqual(['Choose Liora Venn', 'Choose Tamsin Vale', 'Choose Mirela Stone']);

  fireEvent.click(
    screen.getByRole('checkbox', { name: 'Include people with no quality review yet' }),
  );
  expect(shown()).toEqual(['Choose Liora Venn', 'Choose Tamsin Vale']);

  fireEvent.change(screen.getByLabelText('Projects done, at least'), { target: { value: '2' } });
  expect(shown()).toEqual(['Choose Liora Venn']);
  expect(screen.getByText(/Showing 1 of 4/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Clear conditions' }));
  fireEvent.change(screen.getByLabelText('Best quiz, at least'), { target: { value: '90' } });
  expect(shown()).toEqual(['Choose Liora Venn', 'Choose Tamsin Vale', 'Choose Mirela Stone']);

  fireEvent.click(screen.getByRole('button', { name: /Best quiz/ }));
  const order = shown();
  fireEvent.click(screen.getByRole('button', { name: /Best quiz/ }));
  expect(shown()).toEqual([...order].reverse());
});

it('brings people back from chosen past projects by keyword, selects all matching, and sends in chunks of 20', async () => {
  const many = Array.from({ length: 23 }, (_, index) =>
    expert({
      expertId: `0198b3c4-0000-7000-8000-0000000001${String(index).padStart(2, '0')}`,
      name: `Expert ${String(index).padStart(2, '0')}`,
    }),
  );
  const contacted = expert({
    expertId: '0198b3c4-0000-7000-8000-000000000299',
    name: 'Already Mailed',
    contactedAt: '2026-11-30T10:00:00.000Z',
  });
  const asked: Record<string, unknown>[] = [];
  const batches: string[][] = [];
  open((path, input) => {
    if (path === 'projects.opsGet') return projectJobs;
    if (path === 'projects.dormant') {
      asked.push(input as Record<string, unknown>);
      return { experts: [...many, contacted] };
    }
    if (path === 'projects.reactivate') {
      const ids = (input as { expertIds: string[] }).expertIds;
      batches.push(ids);
      return { outcomes: ids.map((expertId) => ({ expertId, result: 'sent' })) };
    }
    return undefined;
  });
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Clinical evidence review (Nov)' }));
  fireEvent.change(screen.getByLabelText('Keyword'), { target: { value: 'oncology' } });
  await waitFor(() =>
    expect(asked.at(-1)).toMatchObject({ fromProjectIds: [pastId], keyword: 'oncology' }),
  );
  fireEvent.change(screen.getByLabelText('Bring them back to'), { target: { value: projectId } });
  await waitFor(() => expect(screen.getByLabelText('Rate')).toHaveValue('120'));
  fireEvent.click(await screen.findByRole('button', { name: 'Select all 23 matching' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send bring-back emails (23)' }));
  const preview = await screen.findByTestId('send-preview');
  expect(preview).toHaveTextContent('23 will get the bring-back email, sent in 2 batches');
  expect(preview).toHaveTextContent('Skipped: 1 contacted about this project in the last 7 days');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(batches.map((ids) => ids.length)).toEqual([20, 3]));
  expect(batches.flat()).not.toContain('0198b3c4-0000-7000-8000-000000000299');
});

it('asks only for identity-verified people when the box is ticked, and badges them', async () => {
  const asked: Record<string, unknown>[] = [];
  open((path, input) => {
    if (path !== 'projects.dormant') return undefined;
    const filter = (input as { identityVerified?: boolean }).identityVerified === true;
    asked.push(input as Record<string, unknown>);
    return {
      experts: filter ? [expert({ idVerified: true })] : [expert({ idVerified: true }), experts[1]],
    };
  });
  await screen.findByRole('checkbox', { name: 'Choose Tamsin Vale' });
  const table = screen.getByRole('table', { name: 'Past experts' });
  expect(within(table).getAllByText('ID verified')).toHaveLength(1);
  expect(asked.at(-1)).not.toHaveProperty('identityVerified');

  fireEvent.click(screen.getByRole('checkbox', { name: 'Identity verified' }));
  await waitFor(() => expect(asked.at(-1)).toMatchObject({ identityVerified: true }));
  await waitFor(() =>
    expect(screen.queryByRole('checkbox', { name: 'Choose Tamsin Vale' })).not.toBeInTheDocument(),
  );
  expect(screen.getByRole('checkbox', { name: 'Choose Liora Venn' })).toBeInTheDocument();
});
