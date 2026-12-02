// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import {
  act,
  cleanup,
  render as renderBare,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { CvUpload } from './cv-upload';
import { DetailsForm, detailsKey, hasUncertain } from './details-form';
import ProfileSlot from './profile.slot';

const api = vi.hoisted(() => ({
  myDetails: vi.fn(),
  saveMyDetails: vi.fn(),
  attachCv: vi.fn(),
  requestUpload: vi.fn(),
  confirmUpload: vi.fn(),
}));

const session = vi.hoisted(() => ({ changed: false }));

vi.mock('../../router', () => {
  // The scope stays the same until the session changes, as in the app.
  const rpc = {
    experts: {
      myDetails: { query: api.myDetails },
      saveMyDetails: { mutate: api.saveMyDetails },
      attachCv: { mutate: api.attachCv },
    },
    files: {
      requestUpload: { mutate: api.requestUpload },
      confirmUpload: { mutate: api.confirmUpload },
    },
  };
  const scope = {
    rpc,
    // Like `trpc.ts`, it says when a request is sent.
    forWrite: (onDispatch: () => void) => ({
      ...rpc,
      experts: {
        ...rpc.experts,
        attachCv: {
          mutate: (...args: unknown[]): unknown => {
            onDispatch();
            return api.attachCv(...args);
          },
        },
      },
    }),
    query: (key: readonly unknown[], read: (rpc: unknown, signal: AbortSignal) => unknown) =>
      queryOptions({ queryKey: key, queryFn: ({ signal }) => read(rpc, signal) }),
  };
  const nextScope = { ...scope };
  return {
    usePrivateApi: () => (session.changed ? nextScope : scope),
    usePrivateAccountId: () => 'account-1',
  };
});

const putFile = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  session.changed = false;
  vi.stubGlobal('fetch', putFile);
  putFile.mockResolvedValue(new Response(null, { status: 200 }));
  api.requestUpload.mockImplementation(() =>
    Promise.resolve({
      fileId: `file-${api.requestUpload.mock.calls.length}`,
      url: 'https://storage.test/upload',
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': '4' },
    }),
  );
  api.confirmUpload.mockImplementation((input: { fileId: string }) => Promise.resolve(input));
  api.attachCv.mockImplementation((input: { fileId: string }) =>
    Promise.resolve({ status: 'attached', fileId: input.fileId, parseId: null }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const failure = (reason: string, status = 412) =>
  new HttpFailure(new Response(null, { status }), {
    error: {
      message: 'failed',
      code: -32003,
      data: {
        code: 'PRECONDITION_FAILED',
        httpStatus: status,
        path: 'experts.saveMyDetails',
        reason,
        requestId: 'req-1',
      },
    },
  });

/**
 * Renders with a real query client, which also stays the same after `rerender`. A test that
 * brings its own client still uses that one, because it is nearer.
 */
function render(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderBare(node, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}
const renderWithQueries = render;

const pdf = () => new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' });

async function chooseCv(file = pdf()) {
  const user = userEvent.setup();
  await user.upload(screen.getByLabelText('Your CV'), file);
  return { user, file };
}

describe('CvUpload', () => {
  it('shows the allowed types and size, then uploads the exact bytes and attaches', async () => {
    const onAttached = vi.fn();
    render(<CvUpload onAttached={onAttached} />);
    expect(
      screen.getByText(/PDF, Word \(\.docx\) or plain text \(\.txt\), up to 10 MB/),
    ).toBeInTheDocument();
    const { user, file } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith('file-1'));

    expect(api.requestUpload).toHaveBeenCalledWith({
      purpose: 'cv',
      contentType: 'application/pdf',
      bytes: file.size,
    });
    const [url, init] = putFile.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://storage.test/upload');
    expect(init.method).toBe('PUT');
    expect(init.body).toBe(file);
    const sent = init.headers as Headers;
    expect(sent.get('content-type')).toBe('application/pdf');
    expect(sent.has('content-length')).toBe(false);
    expect(api.confirmUpload).toHaveBeenCalledWith({ fileId: 'file-1' });
    expect(api.attachCv).toHaveBeenCalledWith({ fileId: 'file-1' });
    expect(screen.getByText(/Applications will use this CV/)).toBeInTheDocument();
  });

  it('refuses a file of the wrong type or size before asking for a link', async () => {
    render(<CvUpload onAttached={vi.fn()} />);
    const user = userEvent.setup({ applyAccept: false });
    await user.upload(
      screen.getByLabelText('Your CV'),
      new File(['x'], 'run.exe', { type: 'application/x-msdownload' }),
    );
    expect(screen.getByText(/This file type is not allowed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload CV' })).toBeDisabled();
    const big = new File(['x'], 'big.pdf', { type: 'application/pdf' });
    Object.defineProperty(big, 'size', { value: 10 * 1024 * 1024 + 1 });
    await user.upload(screen.getByLabelText('Your CV'), big);
    expect(screen.getByText(/larger than 10 MB/)).toBeInTheDocument();
    expect(api.requestUpload).not.toHaveBeenCalled();
  });

  it('keeps the file after a failed PUT and retries only the PUT', async () => {
    putFile.mockRejectedValueOnce(new TypeError('network'));
    const onAttached = vi.fn();
    render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not finish sending');
    expect(screen.getByText('cv.pdf')).toBeInTheDocument();
    expect(screen.getByText(/Send your file: Failed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith('file-1'));
    expect(api.requestUpload).toHaveBeenCalledTimes(1);
    expect(putFile).toHaveBeenCalledTimes(2);
    expect(api.confirmUpload).toHaveBeenCalledTimes(1);
  });

  it('asks for a new link when the upload link has expired', async () => {
    putFile.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const onAttached = vi.fn();
    render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith('file-2'));
    expect(api.requestUpload).toHaveBeenCalledTimes(2);
    expect(putFile).toHaveBeenCalledTimes(2);
  });

  it('retries only the confirmation after it fails', async () => {
    api.confirmUpload.mockRejectedValueOnce(failure('upload_unavailable', 503));
    const onAttached = vi.fn();
    render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('temporarily unavailable');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith('file-1'));
    expect(api.requestUpload).toHaveBeenCalledTimes(1);
    expect(putFile).toHaveBeenCalledTimes(1);
    expect(api.confirmUpload).toHaveBeenCalledTimes(2);
  });

  it('hides an upload that cannot be found, then starts again with a new one', async () => {
    api.confirmUpload.mockRejectedValueOnce(failure('file_not_found', 404));
    const onAttached = vi.fn();
    render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    // This may also mean that access was lost, so nothing private stays, even in this part alone.
    expect(await screen.findByText('Could not load your CV')).toBeInTheDocument();
    expect(screen.queryByLabelText('Your CV')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.queryByText('cv.pdf')).toBeNull();
    await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith('file-2'));
    expect(putFile).toHaveBeenCalledTimes(2);
  });

  it('stops showing progress when the session changes, and can start again', async () => {
    putFile.mockImplementationOnce(
      (_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );
    const onAttached = vi.fn();
    const { rerender } = render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByText(/Send your file: In progress/)).toBeInTheDocument();

    session.changed = true;
    rerender(<CvUpload onAttached={onAttached} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('interrupted');
    expect(screen.queryByText(/In progress/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith('file-2'));
  });

  it('retries only the attachment after it fails', async () => {
    api.attachCv.mockRejectedValueOnce(new Error('connection lost'));
    const onAttached = vi.fn();
    render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    // Changed result. The attach was sent and its answer was lost, so it is uncertain. The
    // person can only retry that same file, which still skips the earlier stages.
    expect(await screen.findByText(/could not confirm that your CV was saved/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try saving that CV again' }));
    await waitFor(() => expect(onAttached).toHaveBeenCalledTimes(1));
    expect(api.requestUpload).toHaveBeenCalledTimes(1);
    expect(putFile).toHaveBeenCalledTimes(1);
    expect(api.confirmUpload).toHaveBeenCalledTimes(1);
    expect(api.attachCv).toHaveBeenCalledTimes(2);
    expect(api.attachCv.mock.calls.map(([input]) => input as unknown)).toEqual([
      { fileId: 'file-1' },
      { fileId: 'file-1' },
    ]);
  });

  it.each([
    ['upload_pdf_encrypted', 'password-protected'],
    ['upload_type_not_allowed', 'type of file is not allowed'],
    ['upload_too_large', 'too large'],
    ['account_blocked', 'cannot change its CV'],
  ])('explains the %s reason from confirmation', async (reason, text) => {
    api.confirmUpload.mockRejectedValueOnce(failure(reason));
    render(<CvUpload onAttached={vi.fn()} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    if (reason === 'account_blocked') {
      expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled();
    }
  });

  it.each([
    ['file_not_ready', 'still being checked', 1, 2],
    ['cv_older_file', 'newer CV is already saved', 2, 1],
  ])(
    'explains a %s refusal and retries from the right stage',
    async (reason, text, requests, confirms) => {
      api.attachCv.mockResolvedValueOnce({ status: 'refused', reason });
      const onAttached = vi.fn();
      render(<CvUpload onAttached={onAttached} />);
      const { user } = await chooseCv();
      await user.click(screen.getByRole('button', { name: 'Upload CV' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(onAttached).toHaveBeenCalledTimes(1));
      // A repeated check keeps the same upload; an older file needs a fresh upload record.
      expect(api.requestUpload).toHaveBeenCalledTimes(requests);
      expect(api.confirmUpload).toHaveBeenCalledTimes(requests === 2 ? 2 : confirms);
    },
  );

  it('blocks a second click while the first is running', async () => {
    let release: (value: unknown) => void = () => undefined;
    api.requestUpload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    render(<CvUpload onAttached={vi.fn()} />);
    const { user } = await chooseCv();
    const button = screen.getByRole('button', { name: 'Upload CV' });
    await user.dblClick(button);
    expect(api.requestUpload).toHaveBeenCalledTimes(1);
    release({ fileId: 'file-1', url: 'https://storage.test/upload', headers: {} });
    await waitFor(() => expect(api.attachCv).toHaveBeenCalledTimes(1));
  });

  it('sends nothing more after it unmounts, whatever its late reply says', async () => {
    let answer: (ticket: unknown) => void = () => undefined;
    api.requestUpload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const onAttached = vi.fn();
    const { unmount } = render(<CvUpload onAttached={onAttached} />);
    const { user } = await chooseCv();
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(api.requestUpload).toHaveBeenCalledTimes(1));
    unmount();
    // Leaving does not cancel the request, because a late refusal must still close other pages.
    answer({ fileId: 'file-1', url: 'https://storage.test/upload', headers: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(putFile).not.toHaveBeenCalled();
    expect(api.confirmUpload).not.toHaveBeenCalled();
    expect(api.attachCv).not.toHaveBeenCalled();
    expect(onAttached).not.toHaveBeenCalled();
  });
});

const saved = {
  details: {
    legalName: 'Ada Lovelace',
    phone: '+44 20 7946 0958',
    countryCode: 'GB',
    timezone: 'Europe/London',
    linkedinUrl: null,
    weeklyHoursAvailable: 12,
    hourlyRate: null,
  },
  complete: true,
  cv: { state: 'none', fileId: null, uploadedAt: null },
};

const field = (name: string | RegExp) => screen.getByLabelText(name);

describe('DetailsForm', () => {
  it('loads saved values into labelled fields', async () => {
    api.myDetails.mockResolvedValue(saved);
    renderWithQueries(<DetailsForm />);
    expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
    expect(field(/Phone number/)).toHaveValue('+44 20 7946 0958');
    expect(field(/Country code/)).toHaveValue('GB');
    expect(field(/Time zone/)).toHaveValue('Europe/London');
    expect(field(/Hours available/)).toHaveValue('12');
  });

  it('shows a retry when the details cannot be loaded', async () => {
    api.myDetails.mockRejectedValueOnce(failure('internal_error', 500));
    api.myDetails.mockResolvedValueOnce(saved);
    renderWithQueries(<DetailsForm />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your details');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText(/Legal name/)).toBeInTheDocument();
  });

  it('shows field errors and sends nothing until the form is valid', async () => {
    api.myDetails.mockResolvedValue({
      ...saved,
      details: { ...saved.details, legalName: null, phone: null },
    });
    renderWithQueries(<DetailsForm />);
    const user = userEvent.setup();
    await screen.findByLabelText(/Legal name/);
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(screen.getByText(/Enter your legal name/)).toBeInTheDocument();
    expect(screen.getByText(/Enter a phone number/)).toBeInTheDocument();
    expect(field(/Legal name/)).toHaveAttribute('aria-invalid', 'true');
    expect(api.saveMyDetails).not.toHaveBeenCalled();
  });

  it('sends exactly the form, with blank optional fields as null', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockResolvedValue({ complete: true });
    const onSaved = vi.fn();
    renderWithQueries(<DetailsForm onSaved={onSaved} />);
    const user = userEvent.setup();
    await screen.findByLabelText(/Legal name/);
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(api.saveMyDetails).toHaveBeenCalledWith({
      legalName: 'Ada Lovelace',
      phone: '+44 20 7946 0958',
      countryCode: 'GB',
      timezone: 'Europe/London',
      linkedinUrl: null,
      weeklyHoursAvailable: 12,
      hourlyRate: null,
    });
    expect(screen.getByText('Your details are saved.')).toBeInTheDocument();
  });

  it('keeps the currency and amount together, in whole minor units', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockResolvedValue({ complete: true });
    renderWithQueries(<DetailsForm />);
    const user = userEvent.setup();
    await screen.findByLabelText(/Legal name/);
    await user.type(field(/Hourly rate in minor units/), '9500');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(screen.getByText(/Enter both a currency and an amount/)).toBeInTheDocument();
    expect(api.saveMyDetails).not.toHaveBeenCalled();

    await user.type(field(/Currency code/), 'jpy');
    expect(screen.getByText(/This reads as JP¥9,500 per hour/)).toBeInTheDocument();
    await user.clear(field(/Currency code/));
    await user.type(field(/Currency code/), 'KWD');
    expect(screen.getByText(/This reads as KWD\s9\.500 per hour/)).toBeInTheDocument();
    await user.clear(field(/Hourly rate in minor units/));
    await user.type(field(/Hourly rate in minor units/), '95.5');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(screen.getByText(/whole number of minor units/)).toBeInTheDocument();
    await user.clear(field(/Hourly rate in minor units/));
    await user.type(field(/Hourly rate in minor units/), '9500');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(api.saveMyDetails).toHaveBeenCalledTimes(1));
    expect(api.saveMyDetails.mock.calls[0]?.[0]).toMatchObject({
      hourlyRate: { minor: 9500, currency: 'KWD' },
    });
  });

  it('keeps what was typed and says why after a server error', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
    renderWithQueries(<DetailsForm />);
    const user = userEvent.setup();
    const name = await screen.findByLabelText(/Legal name/);
    await user.clear(name);
    await user.type(name, 'Grace Hopper');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot be changed right now');
    // Changed rule: a blocked account cannot save, so what was typed is dropped and the form
    // shows a fresh read. Before, the typed text stayed. (Other refusals still keep it.)
    await waitFor(() => expect(field(/Legal name/)).toHaveValue('Ada Lovelace'));
    expect(field(/Phone number/)).toHaveValue('+44 20 7946 0958');
  });

  it('keeps the form and what was typed when a later refresh fails', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockRejectedValueOnce(failure('internal_error', 500));
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockResolvedValue({ complete: true });
    renderWithQueries(<DetailsForm />);
    const user = userEvent.setup();
    const name = await screen.findByLabelText(/Legal name/);
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not check for newer details');
    await user.clear(name);
    await user.type(name, 'Grace Hopper');
    expect(field(/Legal name/)).toHaveValue('Grace Hopper');
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(field(/Legal name/)).toHaveValue('Grace Hopper');
  });

  it.each([401, 403, 404, 410])(
    'clears private details when a later refresh returns %s',
    async (status) => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.myDetails.mockRejectedValue(failure('not_found', status));
      api.saveMyDetails.mockResolvedValue({ complete: true });
      renderWithQueries(<DetailsForm />);
      await screen.findByLabelText(/Legal name/);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Save details' }));
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      expect(screen.queryByLabelText(/Legal name/)).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('Ada Lovelace')).not.toBeInTheDocument();
    },
  );

  it('keeps text typed during a save as unsaved, and says which version was saved', async () => {
    api.myDetails.mockResolvedValue(saved);
    let release: (value: unknown) => void = () => undefined;
    api.saveMyDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const onDirtyChange = vi.fn();
    renderWithQueries(<DetailsForm onDirtyChange={onDirtyChange} />);
    const user = userEvent.setup();
    const name = await screen.findByLabelText(/Legal name/);
    await user.type(name, ' King');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await user.type(name, ' Noel');
    release({ complete: true });
    expect(await screen.findByText(/newer changes are not saved yet/)).toBeInTheDocument();
    expect(screen.queryByText('Your details are saved.')).not.toBeInTheDocument();
    expect(api.saveMyDetails.mock.calls[0]?.[0]).toMatchObject({ legalName: 'Ada Lovelace King' });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // Going back to the saved text leaves nothing to save.
    await user.clear(name);
    await user.type(name, 'Ada Lovelace King');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('does not submit twice while a save is running', async () => {
    api.myDetails.mockResolvedValue(saved);
    let release: (value: unknown) => void = () => undefined;
    api.saveMyDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    renderWithQueries(<DetailsForm />);
    const user = userEvent.setup();
    await screen.findByLabelText(/Legal name/);
    const button = screen.getByRole('button', { name: 'Save details' });
    await user.dblClick(button);
    await user.type(field(/Legal name/), '{Enter}');
    expect(api.saveMyDetails).toHaveBeenCalledTimes(1);
    release({ complete: true });
    await screen.findByText('Your details are saved.');
  });
});

describe('DetailsForm unsaved state', () => {
  const kingSaved = { ...saved, details: { ...saved.details, legalName: 'Ada Lovelace King' } };
  const hold = () => {
    const control: { release: (value: unknown) => void; reject: (error: unknown) => void } = {
      release: () => undefined,
      reject: () => undefined,
    };
    api.saveMyDetails.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          control.release = resolve;
          control.reject = reject;
        }),
    );
    return control;
  };
  let queries: QueryClient;
  function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
    queries = client;
    const onDirtyChange = vi.fn();
    const onSaveStateChange = vi.fn();
    const element = (
      dirty: (dirty: boolean) => void = onDirtyChange,
      state: (state: 'idle' | 'saving' | 'unconfirmed') => void = onSaveStateChange,
    ) => (
      <QueryClientProvider client={client}>
        <DetailsForm onDirtyChange={dirty} onSaveStateChange={state} />
      </QueryClientProvider>
    );
    const view = render(element());
    return { ...view, element, onDirtyChange, onSaveStateChange, client };
  }
  const typeEnd = async (text: string) =>
    userEvent.setup().type(await screen.findByLabelText(/Legal name/), text);
  const save = () => userEvent.setup().click(screen.getByRole('button', { name: 'Save details' }));

  it('counts a running save as unsaved, even when the fields are changed back', async () => {
    api.myDetails.mockResolvedValue(saved);
    const saving = hold();
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    const user = userEvent.setup();
    const name = field(/Legal name/);
    await user.clear(name);
    await user.type(name, 'Ada Lovelace');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('saving');
    saving.release({ complete: true });
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    // The server saved the version with "King", which is not what is on screen.
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.type(name, ' King');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('is saving until the save ends, and a second click sends nothing', async () => {
    api.myDetails.mockResolvedValue(saved);
    const saving = hold();
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    const button = screen.getByRole('button', { name: 'Save details' });
    await userEvent.setup().dblClick(button);
    expect(api.saveMyDetails).toHaveBeenCalledTimes(1);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('saving');
    saving.release({ complete: true });
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('keeps a refused save unsaved even if it was changed back meanwhile, until edited again', async () => {
    api.myDetails.mockResolvedValue(saved);
    const saving = hold();
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    const user = userEvent.setup();
    const name = field(/Legal name/);
    await user.clear(name);
    await user.type(name, 'Ada Lovelace');
    saving.reject(failure('invalid_input', 400));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    // The server refused, so it is not stuck "saving", but it is not counted as saved either.
    expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    // Saving again works and clears it.
    await save();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it('lets a definite refusal be undone by changing the fields back afterwards', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('invalid_input', 400));
    const { onDirtyChange } = mount();
    await typeEnd(' King');
    await save();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    const user = userEvent.setup();
    await user.type(field(/Legal name/), '{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(field(/Legal name/)).toHaveValue('Ada Lovelace');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('does not trust a lost reply: changing back stays unsaved until the server is asked', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    // The check after the lost reply cannot reach the server either.
    api.myDetails.mockRejectedValue(failure('database_unavailable', 503));
    api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed'));
    const user = userEvent.setup();
    await user.type(field(/Legal name/), '{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    // Fields match what we last knew, but the lost save may have changed the server.
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    // Saving again is a safe way to continue.
    api.saveMyDetails.mockResolvedValueOnce({ complete: true });
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
  });

  /** One full turn, so every step that was waiting for a settled promise has run. */
  const fullTurn = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  /**
   * Waits until read number `reads` has finished, the query client holds exactly its result, and
   * the form has had a full turn to handle it.
   */
  const readFinished = async (reads: number) => {
    await waitFor(() => expect(api.myDetails.mock.calls.length).toBeGreaterThanOrEqual(reads));
    const result: unknown = await api.myDetails.mock.results[reads - 1]?.value;
    await waitFor(() => {
      expect(queries.getQueryState(detailsKey)?.fetchStatus).toBe('idle');
      expect(queries.getQueryData(detailsKey)).toEqual(result);
    });
    await fullTurn();
  };
  const lost = () => failure('database_unavailable', 503);
  const backspace = (count: number) => '{Backspace}'.repeat(count);

  it('does not treat an old read as proof, because the lost save may still be running', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await readFinished(2);
    // The read shows the old details, which is also what the server shows before the save lands.
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    await userEvent.setup().type(field(/Legal name/), backspace(5));
    expect(field(/Legal name/)).toHaveValue('Ada Lovelace');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    expect(screen.getByText(/Save them again to be sure/)).toBeInTheDocument();
    expect(screen.queryByText(/failed|check again/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /check/i })).not.toBeInTheDocument();
  });

  it('confirms the only lost save when the read matches exactly what it sent', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue(kingSaved);
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(field(/Legal name/)).toHaveValue('Ada Lovelace King');
  });

  it('confirms against what was sent but still counts different fields on screen as unsaved', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue(kingSaved);
    const saving = hold();
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await typeEnd(' Jr');
    saving.reject(lost());
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(field(/Legal name/)).toHaveValue('Ada Lovelace King Jr');
  });

  it('ignores trimming: what was sent is the trimmed text', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue(kingSaved);
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { onSaveStateChange } = mount();
    await typeEnd(' King  ');
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    expect(api.saveMyDetails.mock.calls[0]?.[0]).toMatchObject({ legalName: 'Ada Lovelace King' });
  });

  it('stays unconfirmed when the read matches neither the old nor the sent details', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue({
      ...saved,
      details: { ...saved.details, legalName: 'Someone Else' },
    });
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await readFinished(2);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
  });

  it.each([
    ['rate', { hourlyRate: { minor: 9500, currency: 'GBP' } }],
    ['hours', { weeklyHoursAvailable: 13 }],
    ['LinkedIn', { linkedinUrl: 'https://linkedin.com/in/ada' }],
  ])('needs every field to match, including %s', async (_label, other) => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue({
      ...saved,
      details: { ...kingSaved.details, ...other },
    });
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await readFinished(2);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
  });

  it('does not let a matching read unblock after two lost saves', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValue(lost());
    const { onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await readFinished(2);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    // The second lost save sends different details, and a read now matches exactly those.
    await typeEnd(' Jr');
    api.myDetails.mockResolvedValue({
      ...saved,
      details: { ...saved.details, legalName: 'Ada Lovelace King Jr' },
    });
    await save();
    await readFinished(3);
    expect(api.saveMyDetails).toHaveBeenCalledTimes(2);
    expect(api.saveMyDetails.mock.calls[1]?.[0]).toMatchObject({
      legalName: 'Ada Lovelace King Jr',
    });
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
  });

  it('does not let a matching read unblock after a lost save and then a refused one', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(lost());
    api.saveMyDetails.mockRejectedValueOnce(failure('invalid_input', 400));
    const { onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await readFinished(2);
    // The refused save sends different details. The read matches the first, lost save only.
    await typeEnd(' Jr');
    api.myDetails.mockResolvedValue(kingSaved);
    await save();
    await readFinished(3);
    expect(api.saveMyDetails).toHaveBeenCalledTimes(2);
    expect(api.saveMyDetails.mock.calls[1]?.[0]).toMatchObject({
      legalName: 'Ada Lovelace King Jr',
    });
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    // A later successful save is still a way forward.
    api.saveMyDetails.mockResolvedValueOnce({ complete: true });
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
  });

  it('ignores a check that finishes after a newer save has started', async () => {
    let finishCheck: (value: unknown) => void = () => undefined;
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = resolve;
        }),
    );
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    const second = hold();
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('saving'));
    await act(async () => finishCheck(kingSaved));
    await fullTurn();
    // The late read changes nothing while the newer save runs.
    expect(onSaveStateChange).toHaveBeenLastCalledWith('saving');
    second.release({ complete: true });
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('ignores a check that finishes after the form has gone', async () => {
    let finishCheck: (value: unknown) => void = () => undefined;
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = resolve;
        }),
    );
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { unmount, onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    unmount();
    const calls = onSaveStateChange.mock.calls.length;
    await act(async () => finishCheck(kingSaved));
    await fullTurn();
    expect(onSaveStateChange.mock.calls.length).toBe(calls);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('ignores a check that finishes after the session changed', async () => {
    let finishCheck: (value: unknown) => void = () => undefined;
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = resolve;
        }),
    );
    api.saveMyDetails.mockRejectedValueOnce(lost());
    const { rerender, element, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    session.changed = true;
    rerender(element());
    await act(async () => finishCheck(kingSaved));
    await fullTurn();
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
  });

  it('does not stay saving when the session changes, and an old reply changes nothing', async () => {
    api.myDetails.mockResolvedValue(saved);
    const saving = hold();
    const { rerender, element, onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    session.changed = true;
    rerender(element());
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed'));
    saving.release({ complete: true });
    // The old request has now ended, and the button is usable again.
    await screen.findByRole('button', { name: 'Save details' });
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    // The person can still save again.
    api.saveMyDetails.mockResolvedValueOnce({ complete: true });
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('says clean when it goes away, and not when only the callbacks change', async () => {
    api.myDetails.mockResolvedValue(saved);
    const { rerender, element, unmount, onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    const nextDirty = vi.fn();
    const nextState = vi.fn();
    rerender(element(nextDirty, nextState));
    expect(nextDirty).toHaveBeenLastCalledWith(true);
    expect(nextDirty).not.toHaveBeenCalledWith(false);
    expect(onDirtyChange).not.toHaveBeenLastCalledWith(false);
    unmount();
    expect(nextDirty).toHaveBeenLastCalledWith(false);
    expect(nextState).toHaveBeenLastCalledWith('idle');
    expect(onSaveStateChange).not.toHaveBeenCalledWith('saving');
  });

  it.each([401, 403, 404, 410])(
    'clears everything when access is lost (%s), and a retry shows only fresh details',
    async (status) => {
      api.myDetails.mockResolvedValueOnce(saved);
      const { client, onDirtyChange, onSaveStateChange } = mount();
      await typeEnd(' King');
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);
      const saving = hold();
      await save();
      api.myDetails.mockRejectedValue(failure('not_found', status));
      await act(async () => {
        await client.invalidateQueries({ queryKey: detailsKey });
      });
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      expect(screen.queryByDisplayValue('Ada Lovelace King')).not.toBeInTheDocument();
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
      expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
      // The cached copy is gone too, not just hidden.
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      // A late reply for the old save brings nothing back.
      saving.release({ complete: true });
      await Promise.resolve();
      expect(screen.queryByLabelText(/Legal name/)).not.toBeInTheDocument();
      // A successful retry shows only what was loaded now.
      api.myDetails.mockReset();
      api.myDetails.mockResolvedValue({
        ...saved,
        details: { ...saved.details, legalName: 'Grace Hopper' },
      });
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
      // Changed result. Before: clean (false). A save was still running when access was lost,
      // so it is uncertain. Only the fact is remembered, and only a good save can clear it.
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);
      expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    },
  );
});

describe('DetailsForm lost replies, lost access and locking', () => {
  type Extra = {
    onSaved?: () => void;
    locked?: boolean;
    lockRef?: { readonly current: boolean };
  };
  function mount(extra: Extra = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onDirtyChange = vi.fn();
    const onSaveStateChange = vi.fn();
    const element = () => (
      <QueryClientProvider client={client}>
        <DetailsForm
          onDirtyChange={onDirtyChange}
          onSaveStateChange={onSaveStateChange}
          {...extra}
        />
      </QueryClientProvider>
    );
    const view = render(element());
    return { ...view, element, onDirtyChange, onSaveStateChange, client };
  }
  const typeEnd = async (text: string) =>
    userEvent.setup().type(await screen.findByLabelText(/Legal name/), text);
  const save = () => userEvent.setup().click(screen.getByRole('button', { name: 'Save details' }));
  const heldRead = () => {
    const control: { release: (value: unknown) => void } = { release: () => undefined };
    api.myDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          control.release = resolve;
        }),
    );
    return control;
  };
  const back = '{Backspace}'.repeat(5);

  it.each([
    ['our own timeout reply (408)', () => failure('request_timeout', 408)],
    [
      'a reply that is not in our format (413)',
      () => new HttpFailure(new Response(null, { status: 413 }), {}),
    ],
    [
      'a reply that is not in our format (400)',
      () => new HttpFailure(new Response(null, { status: 400 }), { message: 'Bad gateway text' }),
    ],
  ])('treats %s as a lost reply, so changing back does not unblock', async (_label, make) => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(make());
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed'));
    await userEvent.setup().type(field(/Legal name/), back);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
  });

  it('still counts our own refusal with a known reason as definite', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('invalid_input', 400));
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
    await userEvent.setup().type(field(/Legal name/), back);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it.each([401, 403, 404, 410])(
    'clears everything when a save is refused with %s, and does not read again by itself',
    async (status) => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.saveMyDetails.mockRejectedValueOnce(failure('not_found', status));
      const { client, onDirtyChange, onSaveStateChange } = mount();
      await typeEnd(' King');
      await save();
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      expect(screen.queryByLabelText(/Legal name/)).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('Ada Lovelace King')).not.toBeInTheDocument();
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
      expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      expect(api.myDetails).toHaveBeenCalledTimes(1);
      // A later server error brings nothing back.
      api.myDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      await screen.findByText('Could not load your details');
      expect(screen.queryByLabelText(/Legal name/)).not.toBeInTheDocument();
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      // A successful retry shows only new data.
      api.myDetails.mockResolvedValueOnce({
        ...saved,
        details: { ...saved.details, legalName: 'Grace Hopper' },
      });
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
    },
  );

  it('forgets a read that was running when access was lost', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    const check = heldRead();
    api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
    api.saveMyDetails.mockRejectedValueOnce(failure('not_found', 404));
    const { client } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    await save();
    expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
    await act(async () => check.release(saved));
    expect(screen.queryByLabelText(/Legal name/)).not.toBeInTheDocument();
    expect(client.getQueryData(detailsKey)).toBeUndefined();
  });

  it('after an account_blocked refusal, drops the edits and shows only a fresh read', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue({
      ...saved,
      details: { ...saved.details, legalName: 'Grace Hopper' },
    });
    api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
    const { onDirtyChange, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(field(/Legal name/)).toHaveValue('Grace Hopper'));
    expect(screen.queryByDisplayValue('Ada Lovelace King')).not.toBeInTheDocument();
    expect(screen.getByText(/cannot be changed right now/)).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
  });

  it('after an account_blocked refusal, clears everything if the fresh read fails', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockRejectedValue(failure('database_unavailable', 503));
    api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
    const { client } = mount();
    await typeEnd(' King');
    await save();
    expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Ada Lovelace King')).not.toBeInTheDocument();
    expect(client.getQueryData(detailsKey)).toBeUndefined();
  });

  it('is free again as soon as a save worked, even while its refresh is still running', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    const refresh = heldRead();
    api.saveMyDetails.mockResolvedValue({ complete: true });
    const onSaved = vi.fn();
    const { onSaveStateChange } = mount({ onSaved });
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
    expect(onSaved).not.toHaveBeenCalled();
    // A second save can start while the old refresh is still running.
    await userEvent.setup().type(field(/Legal name/), ' Jr');
    await save();
    await waitFor(() => expect(api.saveMyDetails).toHaveBeenCalledTimes(2));
    await act(async () => refresh.release(saved));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('does not call onSaved after the form has gone', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    const refresh = heldRead();
    api.saveMyDetails.mockResolvedValue({ complete: true });
    const onSaved = vi.fn();
    const { unmount } = mount({ onSaved });
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    unmount();
    await act(async () => refresh.release(saved));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('locks every field and the save button while locked', async () => {
    api.myDetails.mockResolvedValue(saved);
    mount({ locked: true });
    await screen.findByLabelText(/Legal name/);
    expect(field(/Legal name/)).toBeDisabled();
    expect(field(/Time zone/)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save details' })).toBeDisabled();
  });

  describe('a lost save is not forgotten when the fields are removed and brought back', () => {
    const grace = {
      ...saved,
      details: { ...saved.details, legalName: 'Grace Hopper' },
    };

    it('after a lost save then account_blocked then a good fresh read, stays unconfirmed', async () => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.myDetails.mockResolvedValueOnce(saved); // the check after the lost save
      api.myDetails.mockResolvedValue(grace);
      api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
      api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
      const { onSaveStateChange, client } = mount();
      await typeEnd(' King');
      await save();
      await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
      await save();
      await waitFor(() => expect(field(/Legal name/)).toHaveValue('Grace Hopper'));
      expect(screen.queryByDisplayValue('Ada Lovelace King')).not.toBeInTheDocument();
      expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
      expect(screen.getByText(/could not confirm that your details were saved/)).toBeVisible();
      expect(client.getQueryData(detailsKey)).toMatchObject({
        details: { legalName: 'Grace Hopper' },
      });
    });

    it('after a lost save then a 403 then Retry, stays unconfirmed with only fresh values', async () => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.myDetails.mockResolvedValueOnce(saved);
      api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
      api.saveMyDetails.mockRejectedValueOnce(failure('not_found', 403));
      const { onSaveStateChange, client } = mount();
      await typeEnd(' King');
      await save();
      await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
      await save();
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      expect(screen.queryByDisplayValue('Ada Lovelace King')).not.toBeInTheDocument();
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      api.myDetails.mockResolvedValue(grace);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
      expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    });

    it('also remembers a save that was still running when access was lost', async () => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.saveMyDetails.mockImplementationOnce(() => new Promise(() => undefined));
      const { client, onSaveStateChange } = mount();
      await typeEnd(' King');
      await save();
      await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('saving'));
      api.myDetails.mockRejectedValueOnce(failure('not_found', 404));
      await act(async () => {
        await client.invalidateQueries({ queryKey: detailsKey });
      });
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      api.myDetails.mockResolvedValue(grace);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
      expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    });

    it('does not set the marker for a refusal when no earlier save was lost', async () => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.myDetails.mockResolvedValue(grace);
      api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
      const { onSaveStateChange } = mount();
      await typeEnd(' King');
      await save();
      await waitFor(() => expect(field(/Legal name/)).toHaveValue('Grace Hopper'));
      expect(onSaveStateChange).toHaveBeenLastCalledWith('idle');
    });

    it('is cleared only by a successful save, never by a read or a refusal', async () => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.myDetails.mockResolvedValueOnce(saved);
      api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
      api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
      const { onSaveStateChange } = mount();
      await typeEnd(' King');
      await save();
      await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
      api.myDetails.mockResolvedValue(grace);
      await save();
      await waitFor(() => expect(field(/Legal name/)).toHaveValue('Grace Hopper'));
      // A refused save whose values a later read matches exactly does not clear it either.
      api.saveMyDetails.mockRejectedValueOnce(failure('invalid_input', 400));
      await typeEnd(' Jr');
      api.myDetails.mockResolvedValue({
        ...saved,
        details: { ...saved.details, legalName: 'Grace Hopper Jr' },
      });
      await save();
      await waitFor(() => expect(api.saveMyDetails).toHaveBeenCalledTimes(3));
      await act(async () => {});
      expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
      api.saveMyDetails.mockResolvedValueOnce({ complete: true });
      await save();
      await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
    });
  });

  it('sends nothing when the lock is taken before the screen has caught up', async () => {
    api.myDetails.mockResolvedValue(saved);
    const lockRef = { current: false };
    mount({ lockRef });
    await typeEnd(' King');
    lockRef.current = true;
    await save();
    expect(api.saveMyDetails).not.toHaveBeenCalled();
    lockRef.current = false;
    await save();
    await waitFor(() => expect(api.saveMyDetails).toHaveBeenCalledTimes(1));
  });
});

describe('DetailsForm refusal lists and the uncertain marker', () => {
  function mount() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSaveStateChange = vi.fn();
    const onDirtyChange = vi.fn();
    const view = render(
      <QueryClientProvider client={client}>
        <DetailsForm onSaveStateChange={onSaveStateChange} onDirtyChange={onDirtyChange} />
      </QueryClientProvider>,
    );
    return { ...view, client, onSaveStateChange, onDirtyChange };
  }
  const typeEnd = async (text: string) =>
    userEvent.setup().type(await screen.findByLabelText(/Legal name/), text);
  const save = () => userEvent.setup().click(screen.getByRole('button', { name: 'Save details' }));
  const raw = (status: number) => new HttpFailure(new Response(null, { status }), {});

  it.each([
    ['invalid_input', 400],
    ['rate_limited', 429],
  ])(
    'treats a listed refusal (%s) as definite and clears the marker set before sending',
    async (reason, status) => {
      api.myDetails.mockResolvedValue(saved);
      let during = false;
      api.saveMyDetails.mockImplementationOnce(async () => {
        during = true;
        throw failure(reason, status);
      });
      const { client, onSaveStateChange } = mount();
      await typeEnd(' King');
      await save();
      await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('idle'));
      expect(during).toBe(true);
      expect(hasUncertain(client, 'account-1')).toBe(false);
    },
  );

  it('sets the marker before the request leaves', async () => {
    api.myDetails.mockResolvedValue(saved);
    let seen: boolean | undefined;
    const holder: { client?: QueryClient } = {};
    api.saveMyDetails.mockImplementationOnce(async () => {
      seen = holder.client === undefined ? undefined : hasUncertain(holder.client, 'account-1');
      return { complete: true };
    });
    const mounted = mount();
    holder.client = mounted.client;
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(seen).toBe(true));
    await waitFor(() => expect(hasUncertain(mounted.client, 'account-1')).toBe(false));
  });

  it.each([
    ['an unknown reason in our format', () => failure('some_unknown_reason', 412)],
    ['a plain 408', () => raw(408)],
    ['our own 408', () => failure('request_timeout', 408)],
    ['a raw 400', () => raw(400)],
    ['a raw 429', () => raw(429)],
    ['an unlisted reason on 409', () => failure('try_again', 409)],
  ])('treats %s as uncertain and keeps the marker', async (_label, make) => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(make());
    const { client, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed'));
    expect(hasUncertain(client, 'account-1')).toBe(true);
  });

  it('keeps an earlier uncertain marker after a listed refusal', async () => {
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
    api.saveMyDetails.mockRejectedValueOnce(failure('invalid_input', 400));
    const { client, onSaveStateChange } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed'));
    await save();
    await waitFor(() => expect(api.saveMyDetails).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(hasUncertain(client, 'account-1')).toBe(true);
    expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
  });

  it.each([401, 403, 404, 410])(
    'keeps the marker when an unrecognised %s means access was lost, also after Retry',
    async (status) => {
      api.myDetails.mockResolvedValueOnce(saved);
      api.saveMyDetails.mockRejectedValueOnce(raw(status));
      const { client, onSaveStateChange } = mount();
      await typeEnd(' King');
      await save();
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      expect(screen.queryByLabelText(/Legal name/)).not.toBeInTheDocument();
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      expect(hasUncertain(client, 'account-1')).toBe(true);
      api.myDetails.mockResolvedValue({
        ...saved,
        details: { ...saved.details, legalName: 'Grace Hopper' },
      });
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
      expect(onSaveStateChange).toHaveBeenLastCalledWith('unconfirmed');
    },
  );

  it.each([
    ['signed_out', 401],
    ['wrong_role', 403],
    ['wrong_site', 403],
  ])('a listed %s refusal clears private data and no marker is left', async (reason, status) => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure(reason, status));
    const { client } = mount();
    await typeEnd(' King');
    await save();
    expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
    expect(hasUncertain(client, 'account-1')).toBe(false);
  });

  it('not_found clears private data but keeps the marker, because a plain 404 looks the same', async () => {
    // Changed result. `not_found` used to be on the list. The API also sends it as a flat 404.
    api.myDetails.mockResolvedValueOnce(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('not_found', 404));
    const { client } = mount();
    await typeEnd(' King');
    await save();
    expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
    expect(client.getQueryData(detailsKey)).toBeUndefined();
    expect(hasUncertain(client, 'account-1')).toBe(true);
  });

  it('keeps an earlier marker through a listed lost-access refusal', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValueOnce(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('database_unavailable', 503));
    // A reason that would clear its own marker, so only the earlier save can be keeping it.
    api.saveMyDetails.mockRejectedValueOnce(failure('wrong_role', 403));
    const { client } = mount();
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    await save();
    expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
    expect(hasUncertain(client, 'account-1')).toBe(true);
  });

  it('refreshes after a save worked even when a second save has started', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.saveMyDetails.mockResolvedValueOnce({ complete: true });
    api.saveMyDetails.mockImplementationOnce(() => new Promise(() => undefined));
    const refresh = (() => {
      let release: (value: unknown) => void = () => undefined;
      api.myDetails.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      return { release: (value: unknown) => release(value) };
    })();
    const onSaved = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DetailsForm onSaved={onSaved} />
      </QueryClientProvider>,
    );
    await typeEnd(' King');
    await save();
    await waitFor(() => expect(api.myDetails).toHaveBeenCalledTimes(2));
    await userEvent.setup().type(field(/Legal name/), ' Jr');
    await save();
    await waitFor(() => expect(api.saveMyDetails).toHaveBeenCalledTimes(2));
    await act(async () => refresh.release(saved));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('clears the account_blocked message when a new save starts', async () => {
    api.myDetails.mockResolvedValueOnce(saved);
    api.myDetails.mockResolvedValue(saved);
    api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
    api.saveMyDetails.mockResolvedValueOnce({ complete: true });
    mount();
    await typeEnd(' King');
    await save();
    expect(await screen.findByText(/cannot be changed right now/)).toBeVisible();
    await typeEnd(' Jr');
    await save();
    await waitFor(() => expect(screen.queryByText(/cannot be changed right now/)).toBeNull());
  });
});

describe('Profile controls access for its summary and its form together', () => {
  const grace = { ...saved, details: { ...saved.details, legalName: 'Grace Hopper' } };
  const rawFail = (status: number) => new HttpFailure(new Response(null, { status }), {});

  function open() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <ProfileSlot />
      </QueryClientProvider>,
    );
    return { ...view, client };
  }

  it.each([401, 403, 404, 410])(
    'hides both, reads nothing more even after a rerender, and Retry shows only new data (save refused with %s)',
    async (status) => {
      api.myDetails.mockResolvedValueOnce({ ...saved, complete: true });
      api.saveMyDetails.mockRejectedValueOnce(failure('not_found', status));
      const { client, rerender } = open();
      expect(await screen.findByText('Personal details: Complete')).toBeInTheDocument();
      await userEvent.setup().type(await screen.findByLabelText(/Legal name/), ' King');
      await userEvent.setup().click(screen.getByRole('button', { name: 'Save details' }));
      expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
      expect(screen.queryByText('Personal details: Complete')).toBeNull();
      expect(screen.queryByLabelText(/Legal name/)).toBeNull();
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      const reads = api.myDetails.mock.calls.length;
      rerender(
        <QueryClientProvider client={client}>
          <ProfileSlot />
        </QueryClientProvider>,
      );
      await act(async () => {});
      expect(api.myDetails.mock.calls.length).toBe(reads);
      api.myDetails.mockResolvedValue(grace);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
      expect(screen.getByText('Personal details: Complete')).toBeInTheDocument();
    },
  );

  it('hides both when the summary itself loses access, and when the fresh read after account_blocked fails', async () => {
    api.myDetails.mockResolvedValueOnce({ ...saved, complete: true });
    api.myDetails.mockRejectedValue(rawFail(503));
    api.saveMyDetails.mockRejectedValueOnce(failure('account_blocked', 403));
    const { client } = open();
    await userEvent.setup().type(await screen.findByLabelText(/Legal name/), ' King');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Could not load your details')).toBeInTheDocument();
    expect(screen.queryByText('Personal details: Complete')).toBeNull();
    expect(screen.queryByLabelText(/Legal name/)).toBeNull();
    expect(client.getQueryData(detailsKey)).toBeUndefined();
  });
});

describe('Profile slot', () => {
  it('shows what is saved and says applications use it', async () => {
    api.myDetails.mockResolvedValue({ ...saved, complete: false });
    renderWithQueries(<ProfileSlot />);
    expect(await screen.findByText('CV: Not uploaded yet')).toBeInTheDocument();
    expect(screen.getByText('Personal details: Not complete yet')).toBeInTheDocument();
    expect(screen.getByText(/we use the CV and details saved here/)).toBeInTheDocument();
    const cv = screen.getByRole('region', { name: 'CV' });
    expect(within(cv).getByRole('button', { name: 'Upload CV' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Save details' })).toBeInTheDocument();
  });

  it.each([401, 403, 404, 410])(
    'drops what is saved when access is lost (%s), and a later 503 brings nothing back',
    async (status) => {
      api.myDetails.mockResolvedValueOnce({ ...saved, complete: true });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <ProfileSlot />
        </QueryClientProvider>,
      );
      expect(await screen.findByText('Personal details: Complete')).toBeInTheDocument();
      api.myDetails.mockRejectedValue(failure('not_found', status));
      await act(async () => {
        await client.invalidateQueries({ queryKey: detailsKey });
      });
      await waitFor(() => expect(screen.queryByText('Personal details: Complete')).toBeNull());
      expect(screen.queryByLabelText(/Legal name/)).toBeNull();
      expect(client.getQueryData(detailsKey)).toBeUndefined();
      api.myDetails.mockRejectedValue(failure('database_unavailable', 503));
      await act(async () => {
        await client.invalidateQueries({ queryKey: detailsKey });
      });
      expect(screen.queryByText('Personal details: Complete')).toBeNull();
      expect(screen.queryByLabelText(/Legal name/)).toBeNull();
      expect(client.getQueryData(detailsKey)).toBeUndefined();
    },
  );

  it('shows a retry when the summary cannot load', async () => {
    api.myDetails.mockRejectedValue(failure('internal_error', 500));
    renderWithQueries(<ProfileSlot />);
    expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Try again' }).length).toBeGreaterThan(0);
  });
});
