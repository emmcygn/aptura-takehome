// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

it('lists every integration as real, sandbox or stubbed, with a reason and the production plan', async () => {
  network((path) => (path === 'auth.me' ? { data: { user: account } } : { data: null }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/about-demo'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });

  expect(await screen.findByRole('heading', { level: 1, name: 'About this demo' })).toBeVisible();
  const table = await screen.findByRole('table', { name: 'Every integration in the demo' });
  const status = (name: string) =>
    within(within(table).getByRole('rowheader', { name }).closest('tr')!).getAllByRole('cell')[0];

  for (const name of ['CV parsing (Claude)', 'Quality assessor (Claude)', 'Email (Resend)']) {
    expect(status(name)).toHaveTextContent('Real');
  }
  for (const name of ['E-signature (DocuSign)', 'Identity check (Stripe Identity)']) {
    expect(status(name)).toHaveTextContent('Sandbox');
  }
  for (const name of [
    'Payouts (Trolley-shaped)',
    'Sourcing agent',
    'Tax forms',
    'NPI lookup',
    'Outreach sequence sends',
  ]) {
    expect(status(name)).toHaveTextContent('Stubbed');
  }
  // Header row plus ten integrations, each with a reason and a production plan.
  expect(within(table).getAllByRole('row')).toHaveLength(11);
  expect(within(table).getAllByText(/falls back to the on-site fake/)).toHaveLength(2);
});

it('is in the Internal tools menu group', async () => {
  network((path) => (path === 'auth.me' ? { data: { user: account } } : { data: null }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/about-demo'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  const nav = await screen.findByRole('navigation');
  expect(
    within(within(nav).getByRole('list', { name: 'Internal tools' })).getByRole('link', {
      name: 'About this demo',
    }),
  ).toHaveAttribute('href', '/about-demo');
});
