// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

it('lists every integration as real, sandbox or stubbed, with a reason and the production plan', async () => {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'system.providerModes')
      return {
        data: {
          cv: 'live',
          quality: 'practice',
          email: 'test',
          payouts: 'practice',
          identity: 'practice',
          esign: 'test',
          sourcing: 'practice',
          sequences: 'practice',
        },
      };
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/about-demo'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });

  expect(await screen.findByRole('heading', { level: 1, name: 'About this demo' })).toBeVisible();
  const table = await screen.findByRole('table', { name: 'Every integration in the demo' });
  const status = (name: string) =>
    within(within(table).getByRole('rowheader', { name }).closest('tr')!).getAllByRole('cell')[0];

  await waitFor(() => expect(status('CV parsing (Claude)')).toHaveTextContent('Real'));
  expect(status('Quality assessor (Claude)')).toHaveTextContent('Stubbed');
  expect(status('Email (Resend)')).toHaveTextContent('Sandbox');
  expect(status('E-signature (DocuSign)')).toHaveTextContent('Sandbox');
  expect(status('Identity check (Stripe Identity)')).toHaveTextContent('Stubbed');
  for (const name of [
    'Payouts (Trolley-shaped)',
    'Sourcing agent',
    'Licence number (not verified in demo)',
    'Outreach sequence sends',
  ]) {
    expect(status(name)).toHaveTextContent('Stubbed');
  }
  expect(status('Tax forms')).toHaveTextContent('Not collected (demo)');
  // Header row plus ten integrations, each with a reason and a production plan.
  expect(within(table).getAllByRole('row')).toHaveLength(11);
  expect(within(table).getAllByText(/falls back to the on-site fake/)).toHaveLength(2);
});

it('is in the main menu', async () => {
  network((path) => (path === 'auth.me' ? { data: { user: account } } : { data: null }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/about-demo'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  const nav = await screen.findByRole('navigation');
  expect(within(nav).getByRole('link', { name: 'About this demo' })).toHaveAttribute(
    'href',
    '/about-demo',
  );
});
