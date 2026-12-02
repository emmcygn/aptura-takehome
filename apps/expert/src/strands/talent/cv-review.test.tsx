// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectionError, HttpFailure } from '../../problems';
import { CvReview, type Review } from './cv-review';

const requests = vi.hoisted(() => ({ read: vi.fn(), decide: vi.fn() }));

vi.mock('../../router', () => {
  const rpc = {
    profiles: {
      cvReview: { query: requests.read },
      decideCvSuggestion: { mutate: requests.decide },
    },
  };
  const scope = { rpc };
  return { usePrivateApi: () => scope };
});

const SECRET = 'Senior analyst at Example Clinic';
const suggestion = (over: Partial<Review['suggestions'][number]> = {}) => ({
  id: 'b5f10a44-0ba4-4a1b-8a63-0c9b7e1d8f01',
  field: 'headline' as const,
  status: 'open' as const,
  items: [{ value: SECRET, quote: `${SECRET} quote` }],
  ...over,
});
const review = (over: Partial<Review> = {}): Review => ({
  state: 'ready',
  reason: null,
  isDemo: false,
  isPartial: false,
  revision: 3,
  suggestions: [suggestion()],
  ...over,
});
const failure = (status: number, reason = 'some_reason') =>
  new HttpFailure(new Response(null, { status }), {
    error: {
      code: -32009,
      message: SECRET,
      data: { code: 'CONFLICT', httpStatus: status, reason },
    },
  });

function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CvReview />
    </QueryClientProvider>,
  );
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const pageText = () => document.body.textContent ?? '';

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  requests.decide.mockResolvedValue({ suggestionId: 'x', status: 'added', changed: true });
});

it.each([null, {}, 'unexpected'])(
  'treats a reply it can’t read (%j) as a failed load, without breaking the page',
  async (reply) => {
    requests.read.mockResolvedValue(reply);
    open();
    expect(await screen.findByText("We couldn't load your CV suggestions.")).toBeVisible();
  },
);

it.each(['expired', 'account_blocked'])(
  'clears everything private when a decision is refused with 412 %s',
  async (reason) => {
    const user = userEvent.setup();
    requests.read.mockResolvedValue(review());
    requests.decide.mockRejectedValue(failure(412, reason));
    open();
    expect(await screen.findByText(SECRET)).toBeVisible();
    await user.click(button(/^Accept/));
    await waitFor(() => expect(pageText()).not.toContain(SECRET));
  },
);

it('shows each suggestion with its quote, and says nothing is added until it’s accepted', async () => {
  requests.read.mockResolvedValue(review());
  open();
  expect(await screen.findByText(SECRET)).toBeVisible();
  expect(screen.getByText(new RegExp(`${SECRET} quote`))).toBeVisible();
  expect(screen.getByText('From your CV, not checked')).toBeVisible();
  expect(screen.getByText(/Nothing is added to your profile until you accept it/)).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Suggestions from your CV' })).toBeVisible();
  for (const name of [/^Accept/, /^Edit/, /^Reject/]) expect(button(name)).toBeVisible();
  expect(requests.decide).not.toHaveBeenCalled();
  expect(pageText()).not.toMatch(/verified|confidence|score/i);
});

it('shows suggested skills by their label, but keeps the quote and what it sends unchanged', async () => {
  const user = userEvent.setup();
  requests.read.mockResolvedValue(
    review({
      suggestions: [
        suggestion({
          field: 'skills',
          items: [
            {
              value: 'financial modelling',
              quote: 'financial modelling, SQL',
              label: 'Financial modelling',
            },
            { value: 'sql', quote: 'financial modelling, SQL', label: 'SQL' },
          ],
        }),
      ],
    }),
  );
  requests.decide.mockResolvedValue({ changed: true });
  open();
  expect(await screen.findByText('Financial modelling')).toBeVisible();
  expect(screen.getByText('SQL')).toBeVisible();
  // The quote is exactly what the CV says.
  expect(screen.getAllByText('Your CV says: “financial modelling, SQL”')).toHaveLength(2);

  // Edit starts from the stored terms.
  await user.click(button(/^Edit/));
  expect(screen.getAllByRole('textbox').map((box) => (box as HTMLInputElement).value)).toEqual([
    'financial modelling',
    'sql',
  ]);
  await user.click(button(/^Cancel/));
  await user.click(button(/^Accept/));
  await waitFor(() => expect(requests.decide).toHaveBeenCalledTimes(1));
  expect(requests.decide.mock.calls[0]?.[0]).toEqual({
    suggestionId: 'b5f10a44-0ba4-4a1b-8a63-0c9b7e1d8f01',
    expectedRevision: 3,
    decision: 'accept',
  });
});

it.each(['credentials', 'education'] as const)('never presents %s as proof', async (field) => {
  const value =
    field === 'credentials' ? 'example licence' : { qualification: 'BSc', institution: null };
  requests.read.mockResolvedValue(
    review({ suggestions: [suggestion({ field, items: [{ value, quote: 'q' }] })] }),
  );
  open();
  expect(await screen.findByText('From your CV, not checked')).toBeVisible();
  expect(screen.getByText(/never count as proof/)).toBeVisible();
});

it('labels demo suggestions, and never calls them CV analysis', async () => {
  requests.read.mockResolvedValue(review({ isDemo: true }));
  open();
  expect(await screen.findByRole('heading', { name: 'Demo suggestions' })).toBeVisible();
  expect(screen.getByText(/Your CV hasn't been analysed/)).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Suggestions from your CV' })).toBeNull();
});

it.each([
  ['off', null, /CV reading isn't available yet/],
  ['waiting', null, /waiting to be read/],
  ['unreadable', 'encrypted', /can't be read yet.*password/],
  ['unreadable', 'type_mismatch', /can't be read yet.*PDF or plain text/],
  ['unreadable', 'no_text', /can't be read yet.*scan/],
  ['failed', 'unavailable', /couldn't finish reading/],
  ['failed', 'daily_limit', /limit/],
  ['out_of_date', null, /out of date/],
  ['no_suggestions', null, /No suggestions/],
  ['not_read', null, /hasn't been read/],
  ['no_cv', null, /Add a CV/],
] as const)('explains the %s state (%s)', async (state, reason, text) => {
  requests.read.mockResolvedValue(review({ state, reason, suggestions: [] }));
  open();
  await waitFor(() => expect(pageText()).toMatch(text));
  expect(screen.queryByRole('button', { name: /^Accept/ })).toBeNull();
});

it('accepts once, then shows what’s saved', async () => {
  const user = userEvent.setup();
  const reply = later<unknown>();
  requests.decide.mockReturnValue(reply.promise);
  requests.read
    .mockResolvedValueOnce(review())
    .mockResolvedValue(review({ suggestions: [suggestion({ status: 'added' })] }));
  open();
  await screen.findByText(SECRET);
  await user.dblClick(button(/^Accept/));
  await user.click(button(/^Reject/));
  expect(requests.decide).toHaveBeenCalledTimes(1);
  expect(requests.decide.mock.calls[0]?.[0]).toEqual({
    suggestionId: suggestion().id,
    expectedRevision: 3,
    decision: 'accept',
  });
  await act(async () => {
    reply.resolve({ suggestionId: 'x', status: 'added', changed: true });
    await reply.promise;
  });
  expect(await screen.findByText('Accepted')).toBeVisible();
  expect(screen.queryByRole('button', { name: /^Accept/ })).toBeNull();
});

// Review comment: more difference between the actions on /profile, with subtle greys and lines.
it('sets the three actions apart and rules off each suggestion', async () => {
  requests.read.mockResolvedValue(review());
  open();
  await screen.findByText(SECRET);
  expect(button(/^Accept/).className).toContain('bg-ink');
  expect(button(/^Edit/).className).toContain('border-control');
  expect(button(/^Reject/).className).not.toContain('border-control');
  expect(button(/^Reject/).className).not.toContain('bg-ink');
  for (const section of screen.getAllByTestId('cv-suggestion')) {
    expect(section.className).toContain('border-t');
  }
});

it('sends an edit as the expert’s own words, and says the quote isn’t proof of it', async () => {
  const user = userEvent.setup();
  requests.read.mockResolvedValue(review());
  open();
  await screen.findByText(SECRET);
  await user.click(button(/^Edit/));
  expect(screen.getByText(/your own statement/)).toBeVisible();
  const input = screen.getByRole('textbox');
  await user.clear(input);
  await user.type(input, '  My own title ');
  await user.click(button('Save my version'));
  expect(requests.decide.mock.calls[0]?.[0]).toMatchObject({
    decision: 'edit',
    edited: { field: 'headline', value: 'My own title' },
  });
});

it('edits a list of jobs, sends blanks as null, and can leave some out', async () => {
  const user = userEvent.setup();
  const job = (title: string) => ({
    value: { title, organisation: 'Old Co', start: '2015', end: null, current: false },
    quote: title,
  });
  requests.read.mockResolvedValue(
    review({
      suggestions: [suggestion({ field: 'experience', items: [job('First'), job('Second')] })],
    }),
  );
  open();
  await screen.findAllByText(/First/);
  await user.click(button(/^Edit/));
  await user.click(button('Leave out item 2'));
  await user.clear(screen.getByLabelText('Organisation'));
  await user.click(button('Save my version'));
  expect(requests.decide.mock.calls[0]?.[0]).toMatchObject({
    edited: {
      field: 'experience',
      value: [{ title: 'First', organisation: null, start: '2015', end: null, current: false }],
    },
  });
});

it('never resends an uncertain Accept, and checks what’s saved first', async () => {
  const user = userEvent.setup();
  requests.decide.mockRejectedValue(new ConnectionError());
  requests.read
    .mockResolvedValueOnce(review())
    .mockRejectedValueOnce(new ConnectionError())
    .mockResolvedValue(review({ suggestions: [suggestion({ status: 'added' })] }));
  open();
  await screen.findByText(SECRET);
  await user.click(button(/^Accept/));
  expect(await screen.findByText(/couldn't tell if that was saved/)).toBeVisible();
  // The check failed too, so nothing can be sent until we know what's saved.
  await user.click(button(/^Accept/));
  await user.click(button(/^Reject/));
  expect(requests.decide).toHaveBeenCalledTimes(1);
  await user.click(button('Check what’s saved'));
  expect(await screen.findByText('Accepted')).toBeVisible();
  expect(requests.decide).toHaveBeenCalledTimes(1);
});

it('shows the latest version after a conflict, without resending', async () => {
  const user = userEvent.setup();
  requests.decide.mockRejectedValue(failure(409, 'stale_state'));
  requests.read.mockResolvedValue(review());
  open();
  await screen.findByText(SECRET);
  await user.click(button(/^Accept/));
  expect(await screen.findByText(/changed.*nothing was saved/i)).toBeVisible();
  expect(requests.read).toHaveBeenCalledTimes(2);
  expect(requests.decide).toHaveBeenCalledTimes(1);
  expect(pageText()).not.toContain('some_reason');
});

it.each([401, 403, 404, 410])(
  'clears everything after a %i, and a late reply can’t put it back',
  async (status) => {
    const user = userEvent.setup();
    const lateRead = later<Review>();
    requests.read.mockResolvedValueOnce(review()).mockReturnValueOnce(lateRead.promise);
    requests.decide.mockRejectedValueOnce(failure(500));
    open();
    await screen.findByText(SECRET);
    // This uncertain Accept starts a check that's slow to reply.
    await user.click(button(/^Accept/));
    await waitFor(() => expect(requests.read).toHaveBeenCalledTimes(2));
    requests.read.mockRejectedValueOnce(failure(status));
    await user.click(button('Check what’s saved'));
    await waitFor(() => expect(pageText()).not.toContain(SECRET));
    expect(screen.getByText(/can't show your CV suggestions/)).toBeVisible();
    await act(async () => {
      lateRead.resolve(review());
      await lateRead.promise;
    });
    expect(pageText()).not.toContain(SECRET);
    expect(requests.decide).toHaveBeenCalledTimes(1);
  },
);

it.each([401, 403, 404, 410])('clears everything when a decision gets a %i', async (status) => {
  const user = userEvent.setup();
  const decision = later<unknown>();
  requests.read.mockResolvedValue(review());
  requests.decide.mockReturnValue(decision.promise);
  open();
  await screen.findByText(SECRET);
  await user.click(button(/^Edit/));
  await user.click(button('Save my version'));
  await act(async () => {
    decision.reject(failure(status));
    await decision.promise.catch(() => {});
  });
  await waitFor(() => expect(pageText()).not.toContain(SECRET));
  expect(screen.queryByRole('textbox')).toBeNull();
  // It doesn't read again until the person asks it to.
  expect(requests.read).toHaveBeenCalledTimes(1);
  await user.click(button('Try again'));
  expect(await screen.findByText(SECRET)).toBeVisible();
});

it('lets only the newest read change the page', async () => {
  const user = userEvent.setup();
  const slow = later<Review>();
  requests.read
    .mockResolvedValueOnce(review({ state: 'waiting', suggestions: [] }))
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValue(review({ state: 'out_of_date', suggestions: [] }));
  open();
  await user.click(await screen.findByRole('button', { name: 'Check again' }));
  await user.click(button('Check again'));
  expect(await screen.findByText(/out of date/)).toBeVisible();
  await act(async () => {
    slow.resolve(review());
    await slow.promise;
  });
  expect(pageText()).not.toContain(SECRET);
});

it('shows a plain problem when the first read fails, and never the server’s text', async () => {
  const user = userEvent.setup();
  requests.read.mockRejectedValueOnce(failure(500)).mockResolvedValue(review());
  open();
  expect(await screen.findByText(/couldn't load your CV suggestions/)).toBeVisible();
  expect(pageText()).not.toContain(SECRET);
  await user.click(button('Try again'));
  const list = within(await screen.findByRole('region', { name: 'Headline' }));
  expect(list.getByText(SECRET)).toBeVisible();
});
