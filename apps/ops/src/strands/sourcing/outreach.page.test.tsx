// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';
import { emailParagraphs } from './outreach.page';

const items = ['Daniel Price', 'Juno Yewbarrow', 'Halina Velvetine'].map((name, index) => ({
  id: `0198b3c4-0000-7000-8000-00000000000${index + 1}`,
  displayId: `prs_${index + 1}`,
  name,
  sources: [{ kind: 'publication', label: 'Oncology publications scrape' }],
}));

const preview = {
  key: 'outreach.first_touch',
  version: 1,
  variables: ['first_name', 'invite_url'],
  subject: 'Lena, paid expert review work that fits your background',
  to: 'lena.ortiz@example.com',
  text: 'Hi Lena,\n\nIf you are open to it, create your profile here:\nhttps://app.example.test/sign-up?invite=PREVIEW-TOKEN\n\nAptura Expert Network',
};

function open() {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'outreach.prospects') return { data: { items } };
    if (path === 'outreach.preview') return { data: preview };
    if (path === 'outreach.enrollments') {
      return { data: { items: [], nextCursor: null, total: { count: 0, exact: true } } };
    }
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/outreach'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
}

it('splits the text body into paragraphs, keeps line breaks and marks links', () => {
  expect(emailParagraphs(preview.text)).toEqual([
    [{ text: 'Hi Lena,', kind: 'text' }],
    [
      { text: 'If you are open to it, create your profile here:', kind: 'text' },
      { text: '', kind: 'break' },
      { text: 'https://app.example.test/sign-up?invite=PREVIEW-TOKEN', kind: 'link' },
    ],
    [{ text: 'Aptura Expert Network', kind: 'text' }],
  ]);
});

it('shows the preview as an email, not a code block', async () => {
  open();
  const email = await screen.findByRole('article', { name: 'Email preview' });
  expect(within(email).getByText(preview.subject)).toBeVisible();
  expect(within(email).getByText('Hi Lena,').closest('p')).not.toBeNull();
  expect(email.querySelector('pre')).toBeNull();
  expect(within(email).getByText(/PREVIEW-TOKEN/)).toHaveClass('underline');
});

it('lists people in tidy rows, with a count, choose all and clear', async () => {
  open();
  const list = await screen.findByRole('list', { name: 'New prospects' });
  expect(await within(list).findAllByRole('listitem')).toHaveLength(3);
  expect(screen.getByText('0 of 3 chosen')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Choose all' }));
  expect(screen.getByText('3 of 3 chosen')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Send to 3 people' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  fireEvent.click(within(list).getByRole('checkbox', { name: 'Choose Juno Yewbarrow' }));
  expect(screen.getByText('1 of 3 chosen')).toBeInTheDocument();
});
