// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

export const aId = '0198b3c4-0000-7000-8000-0000000000a1';
export const bId = '0198b3c4-0000-7000-8000-0000000000b1';
const pairId = '0198b3c4-0000-7000-8000-0000000000c1';

const sources = {
  dedup: { autoMerges: 9, manualMerges: 0, openReview: 1, unchecked: 0 },
  sources: [
    {
      id: '0198b3c4-0000-7000-8000-0000000000d1',
      label: 'Referral CSV (November)',
      kind: 'referral',
      records: 35,
      createdAt: '2026-12-02T14:25:00.000Z',
    },
  ],
};

const pairs = [
  {
    id: pairId,
    score: 0.88,
    a: { id: aId, displayId: 'prs_a1', name: 'Priya Fernsby', headline: 'Health economist' },
    b: { id: bId, displayId: 'prs_b1', name: 'Priyanka Fernsby', headline: 'Health economist' },
  },
];

export function openSourcing(
  path: string,
  respond: (path: string, input: unknown) => unknown = () => undefined,
) {
  const calls: { path: string; input: unknown }[] = [];
  network((called, input) => {
    calls.push({ path: called, input });
    if (called === 'auth.me') return { data: { user: account } };
    const custom = respond(called, input);
    if (custom !== undefined) return { data: custom };
    if (called === 'outreach.sources') return { data: sources };
    if (called === 'outreach.reviewPairs') return { data: pairs };
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return { router, calls };
}

it('keeps possible duplicates on their own tab, with a count', async () => {
  const { router } = openSourcing('/sourcing');
  expect(await screen.findByText('Referral CSV (November)')).toBeVisible();
  expect(screen.getByRole('note', { name: 'Practice provider' })).toHaveTextContent(
    'the sourcing agent is a stub',
  );
  expect(screen.queryByText('Priyanka Fernsby')).not.toBeInTheDocument();
  const tab = await screen.findByRole('tab', { name: 'Possible duplicates 1' });

  fireEvent.mouseDown(tab);
  fireEvent.click(tab);
  expect(await screen.findByText('Priyanka Fernsby')).toBeVisible();
  await waitFor(() => expect(router.state.location.searchStr).toBe('?tab=duplicates'));
  expect(screen.queryByText('Referral CSV (November)')).not.toBeInTheDocument();
});

it('opens the duplicates tab from a link, and points to the intake gateway on the overview', async () => {
  openSourcing('/sourcing?tab=duplicates');
  expect(await screen.findByText('Priyanka Fernsby')).toBeVisible();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Overview' }));
  const panel = await screen.findByRole('tabpanel', { name: 'Overview' });
  expect(within(panel).getByRole('link', { name: 'Sources' })).toHaveAttribute('href', '/sources');
});

function prospect(id: string, name: string, fields: Record<string, string | null>) {
  return {
    id,
    name,
    records: [
      {
        id: `${id.slice(0, -2)}ff`,
        sourceLabel: 'Referral CSV (November)',
        fullName: name,
        email: null,
        linkedin: null,
        npi: null,
        orcid: null,
        phone: null,
        employer: null,
        title: null,
        ...fields,
      },
    ],
  };
}

it('compares a pair side by side in place, collapses it, and merges from the panel', async () => {
  const { calls } = openSourcing('/sourcing?tab=duplicates', (path, input) => {
    if (path === 'outreach.prospect') {
      const { prospectId } = input as { prospectId: string };
      return prospectId === aId
        ? prospect(aId, 'Priya Fernsby', {
            email: 'priya@example.com',
            employer: 'Granite Peak Capital',
            title: 'Health economist',
          })
        : prospect(bId, 'Priyanka Fernsby', {
            email: 'priyanka@example.com',
            employer: 'Granite Peak Capital',
            title: 'Health economist',
          });
    }
    if (path === 'outreach.decideReview') return { status: 'merged' };
    return undefined;
  });
  const toggle = await screen.findByRole('button', { name: /Priya Fernsby and Priyanka Fernsby/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(calls.some(({ path }) => path === 'outreach.prospect')).toBe(false);

  fireEvent.click(toggle);
  const table = await screen.findByRole('table', {
    name: 'Priya Fernsby and Priyanka Fernsby side by side',
  });
  const row = (label: string) =>
    within(table).getByRole('rowheader', { name: label }).closest('tr');
  expect(row('Employer')).toHaveAttribute('data-state', 'same');
  expect(row('Email')).toHaveAttribute('data-state', 'different');
  expect(row('NPI')).toHaveAttribute('data-state', 'missing');
  const links = within(table).getAllByRole('link', { name: 'View full record' });
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    `/prospects/${aId}`,
    `/prospects/${bId}`,
  ]);

  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
  expect(screen.queryByRole('table', { name: /side by side/ })).not.toBeInTheDocument();
  fireEvent.click(toggle);
  await screen.findByRole('table', { name: /side by side/ });

  fireEvent.click(screen.getByRole('button', { name: 'Merge these two' }));
  expect(await screen.findByText('Merged.')).toBeVisible();
  expect(calls.find(({ path }) => path === 'outreach.decideReview')?.input).toEqual({
    pairId,
    decision: 'merge',
  });
});
