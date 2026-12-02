// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from './router';
import { account, network } from './test/network';

const ref = 'fake-env-597027fb-1a18-463e-af15-76bfda53137d';
const returnUrl = 'http://localhost:5173/onboarding';
const missing = /has no text, or we can’t show all of it safely/;
// Hard to see in this file, so use their code points.
const chars = (...codes: number[]) => String.fromCodePoint(...codes);

function openPage() {
  return render(
    <App
      router={createAppRouter(createMemoryHistory({ initialEntries: [`/fake/sign/${ref}`] }))}
    />,
  );
}

function open(html: string, canSign?: false) {
  const sent: string[] = [];
  let status = 'sent';
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get')
      return { data: { status, html, signerName: 'Alex Example', returnUrl, canSign } };
    if (path === 'fakeProviders.esign.status') return { data: { status, returnUrl } };
    sent.push(path);
    status = 'declined';
    return { data: { status, returnUrl } };
  });
  openPage();
  return sent;
}

const savedMarker = () =>
  Object.entries(localStorage).find(([key]) => key.includes(':fake-answer:'))?.[1];

it.each([
  ['nothing', ''],
  ['spaces', '<p> &nbsp;\n</p>'],
  ['only punctuation', '<p>--- ...</p>'],
  ['zero-width characters', `<p>&ZeroWidthSpace;&#8203;${chars(0x2060, 0xfeff)}</p>`],
  [
    'letters that show as blank',
    `<p>${chars(0x3164, 0x115f, 0x1160, 0xffa0, 0x2800, 0x13441, 0x13442)}</p>`,
  ],
  // The server once accepted these, but a browser reads no letters or numbers in them.
  ['col', '<col>Clauses'],
  ['hidden between quotes in names', '<p a" hidden b">Clauses</p>'],
  ['a quoted value that never closes', '<p a" b=">Clauses'],
  ['a comment that closes at once', '<!--><p hidden>-->Clauses'],
  ['a comment that closes with --!>', '<!-- --!><p hidden>-->Clauses'],
  ['a comment in style', '<style><!--</style><p hidden>--></style>Clauses'],
  ['a comment in title', '<title><!--</title><p hidden>-->Clauses'],
  ['a longer style closing tag', '<style></style->Clauses'],
  ['a longer style tag', '<style.x><script></style>Clauses'],
  ['CDATA in SVG', '<svg><style><![CDATA[></style>Clauses]]>'],
  ['hidden text', '<p hidden>Clauses</p>'],
  ['a template', '<template>Clauses</template>'],
  ['noscript text', '<noscript>Clauses</noscript>'],
  ['a comment', '<!-- Clauses -->'],
  ['a script and styles', '<script>Clauses</script><style>Clauses</style>'],
])('cannot sign an agreement with %s, but can decline it', async (_name, html) => {
  const sent = open(html);
  expect(await screen.findByText(missing)).toBeVisible();
  expect(screen.queryByLabelText(/^Your name/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
  expect(sent).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: 'Decline demo contract' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
  expect(
    await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
  ).toBeVisible();
  expect(sent).toEqual(['fakeProviders.esign.decline']);
  // The finished page still says why there's no text.
  expect(await screen.findByText(missing)).toBeVisible();
  expect(screen.queryByText('Placeholder agreement (demo)')).toBeNull();
});

it('hides text that the server will not accept, but can decline it', async () => {
  const sent = open('<p hidden>No</p><p>Clauses</p>', false);
  expect(await screen.findByText(missing)).toBeVisible();
  expect(screen.getByRole('note', { name: 'Practice provider' })).toHaveTextContent(
    'Demo only: nothing here is real. This is a placeholder agreement, not a contract.',
  );
  expect(screen.queryByText('Clauses')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Decline demo contract' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
  expect(
    await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
  ).toBeVisible();
  expect(sent).toEqual(['fakeProviders.esign.decline']);
});

it.each([
  ['the server will not accept it', { html: '<p>Clauses</p>', canSign: false }],
  ['it has no text', { html: '<p> </p>' }],
])('cannot retry a signature with no reply, or decline, once %s', async (_name, changed) => {
  let view: { html: string; canSign?: boolean } = { html: '<p>Clauses</p>' };
  const sent: string[] = [];
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get')
      return { data: { status: 'sent', signerName: account.fullName, returnUrl, ...view } };
    if (path === 'fakeProviders.esign.status') return { data: { status: 'sent', returnUrl } };
    sent.push(path);
    throw new TypeError('lost reply');
  });
  const first = openPage();
  fireEvent.change(await screen.findByLabelText(/^Your name/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await screen.findByRole('button', { name: 'Check status again' });
  const marker = savedMarker();
  expect(marker).toBeDefined();
  first.unmount();

  view = changed;
  openPage();
  expect(await screen.findByText(missing)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Check status again' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Decline demo contract' })).toBeNull();
  expect(screen.queryByText('Clauses')).toBeNull();
  // The earlier signature might still be saved, so keep its marker.
  expect(savedMarker()).toBe(marker);
  expect(sent).toEqual(['fakeProviders.esign.sign']);
});

it('keeps an uncertain signature when its retry gets a 404', async () => {
  const sent: unknown[] = [];
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get')
      return {
        data: { status: 'sent', signerName: account.fullName, returnUrl, html: '<p>Clauses</p>' },
      };
    if (path === 'fakeProviders.esign.status') return { data: { status: 'sent', returnUrl } };
    sent.push(input);
    if (sent.length === 1) throw new TypeError('lost reply');
    return { status: 404, reason: 'not_found' };
  });
  openPage();
  fireEvent.change(await screen.findByLabelText(/^Your name/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await screen.findByRole('button', { name: 'Check status again' });
  const answerId = (value: unknown) => (value as { answerId: string }).answerId;
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Check status again' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    ),
  );
  expect(answerId(sent[1])).toBe(answerId(sent[0]));
  expect(answerId(JSON.parse(savedMarker() ?? '{}'))).toBe(answerId(sent[0]));
  expect(screen.queryByRole('button', { name: 'Decline demo contract' })).toBeNull();
});

it.each([
  ['one letter', 'A', 'A'],
  ['another script', '<p>契約</p>', '契約'],
  ['simple tags', '<h2>Clauses</h2>', 'Clauses'],
])('can sign an agreement with %s', async (_name, html, text) => {
  open(html);
  expect(await screen.findByRole('button', { name: 'Sign demo contract' })).toBeVisible();
  expect(screen.getByText(text)).toBeVisible();
  expect(screen.queryByText(missing)).toBeNull();
});
