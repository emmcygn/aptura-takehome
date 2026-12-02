// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const applicationId = '0198b3c4-0000-7000-8000-000000000001';
const offerId = '0198b3c4-0000-7000-8000-000000000002';

function target(offerStatus: string | null) {
  return {
    expertName: 'Ada Expert',
    jobTitle: 'Clinical reviewer',
    projectName: 'Trial review',
    applicationStatus: 'passed',
    offerStatus,
    pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 5000, maxMinor: 5000 },
    defaults: { rateMinor: 5000, currency: 'GBP', rateUnit: 'hour' },
  };
}

/**
 * The offer page with a fake API. The first read shows no offer. `after` is the
 * offer status the server has once Send returns, or `unreadable` if reading it
 * then fails.
 */
function open(after: string) {
  const state = { sent: false };
  const calls: string[] = [];
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    calls.push(path);
    if (path === 'onboarding.offerDefaults') {
      // A 503 isn't tried again, so the test doesn't wait for a retry.
      if (state.sent && after === 'unreadable') {
        return { status: 503, reason: 'database_unavailable' };
      }
      return { data: target(state.sent ? after : null) };
    }
    if (path === 'onboarding.sendOffer') {
      state.sent = true;
      return { data: { offerId } };
    }
    throw new Error(`Unexpected request to ${path}`);
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/applications/${applicationId}/offer`] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

async function reviewAndSend() {
  fireEvent.click(await screen.findByRole('button', { name: 'Review offer' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Send offer' }));
}

it('says the offer was sent when the server shows it as sent', async () => {
  open('sent');
  await reviewAndSend();
  expect(await screen.findByRole('heading', { name: 'Offer sent' })).toBeInTheDocument();
});

it('shows a withdrawn offer as withdrawn when an exact repeat returns it', async () => {
  // Another tab sent these terms and ops withdrew that offer. Send safely returns its ID.
  const calls = open('withdrawn');
  await reviewAndSend();
  expect(
    await screen.findByRole('heading', { name: 'This application already has an offer' }),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      'No new offer was sent. Its status is: withdrawn. Only one offer can be sent.',
    ),
  ).toHaveAttribute('role', 'status');
  expect(screen.queryByRole('heading', { name: 'Offer sent' })).not.toBeInTheDocument();
  expect(screen.queryByText(/has been sent/)).not.toBeInTheDocument();
  expect(calls.filter((path) => path === 'onboarding.sendOffer')).toHaveLength(1);
});

it('says the offer was sent if its status can’t be read after Send', async () => {
  const calls = open('unreadable');
  await reviewAndSend();
  expect(
    await screen.findByText(
      'The offer was sent, but we couldn’t load its status. Reload the page.',
    ),
  ).toHaveAttribute('role', 'status');
  expect(screen.queryByRole('button', { name: 'Review offer' })).not.toBeInTheDocument();
  expect(calls.filter((path) => path === 'onboarding.sendOffer')).toHaveLength(1);
});

it('links back to the application it came from', async () => {
  open('sent');
  expect(await screen.findByRole('link', { name: 'Back to the application' })).toHaveAttribute(
    'href',
    `/applicants/${applicationId}`,
  );
});
