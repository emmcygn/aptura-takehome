// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { cleanup, render as renderBare, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { CvUpload } from './cv-upload';

/** `onDirtyChange` says when a chosen CV has not been saved yet. */

const api = vi.hoisted(() => ({
  attachCv: vi.fn(),
  requestUpload: vi.fn(),
  confirmUpload: vi.fn(),
}));

const session = vi.hoisted(() => ({ changed: false }));

vi.mock('../../router', () => {
  const rpc = {
    experts: { attachCv: { mutate: api.attachCv } },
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
  // The scope stays the same until the session changes, as in the app.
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
      fileId: 'file-1',
      url: 'https://storage.test/upload',
      headers: { 'Content-Type': 'application/pdf' },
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

const pdf = (name = 'cv.pdf') => new File(['%PDF'], name, { type: 'application/pdf' });

/** Renders with a real query client, which also stays the same after `rerender`. */
function render(node: React.ReactNode) {
  const client = new QueryClient();
  return renderBare(node, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

it('does not work without a query client, so its safety checks cannot be off', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(() => renderBare(<CvUpload onAttached={vi.fn()} />)).toThrow('No QueryClient set');
  vi.restoreAllMocks();
});

describe('CvUpload onDirtyChange', () => {
  it('is clean until a file is chosen, dirty while it is unsaved, clean once saved', async () => {
    const onDirtyChange = vi.fn();
    render(<CvUpload onAttached={vi.fn()} onDirtyChange={onDirtyChange} />);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/Your CV is saved/);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('stays dirty after a failed upload, so the chosen file is still guarded', async () => {
    api.confirmUpload.mockRejectedValueOnce(
      new HttpFailure(new Response(null, { status: 412 }), {
        error: {
          message: 'failed',
          code: -32003,
          data: { code: 'PRECONDITION_FAILED', httpStatus: 412, reason: 'upload_missing' },
        },
      }),
    );
    const onDirtyChange = vi.fn();
    render(<CvUpload onAttached={vi.fn()} onDirtyChange={onDirtyChange} />);
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it('is clean again when the chosen file is removed', async () => {
    const onDirtyChange = vi.fn();
    render(<CvUpload onAttached={vi.fn()} onDirtyChange={onDirtyChange} />);
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('is dirty again when a new file is chosen after a save', async () => {
    const onDirtyChange = vi.fn();
    render(<CvUpload onAttached={vi.fn()} onDirtyChange={onDirtyChange} />);
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/Your CV is saved/);
    await user.upload(screen.getByLabelText('Your CV'), pdf('newer.pdf'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it('says clean when it goes away with a file still unsaved', async () => {
    const onDirtyChange = vi.fn();
    const { unmount } = render(<CvUpload onAttached={vi.fn()} onDirtyChange={onDirtyChange} />);
    await userEvent.setup().upload(screen.getByLabelText('Your CV'), pdf());
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('cannot choose another file until a stopped upload has settled', async () => {
    // After the session changes, the old request is stopped but may settle late. The picker
    // stays disabled until then, so that late failure can never land on a newer choice.
    let failLate: () => void = () => undefined;
    api.attachCv.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failLate = () => reject(new DOMException('Cancelled', 'AbortError'));
        }),
    );
    const onAttached = vi.fn();
    const onDirtyChange = vi.fn();
    const form = () => <CvUpload onAttached={onAttached} onDirtyChange={onDirtyChange} />;
    const { rerender } = render(form());
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(api.attachCv).toHaveBeenCalledTimes(1));

    session.changed = true;
    rerender(form());
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove cv.pdf' })).toBeDisabled();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    failLate();
    // Changed result. This attach was sent, so it may still reach the server. Before, the picker
    // worked again here. Now no other CV can be chosen until this exact file is settled.
    // The real app also starts a new query client for a new session, which `cv-attach` tests.
    expect(await screen.findByText(/could not confirm that your CV was saved/)).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Try saving that CV again' })).toBeEnabled();
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByText('1 file chosen: cv.pdf')).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(onAttached).not.toHaveBeenCalled();
  });

  it('locks the picker, remove and upload while locked', async () => {
    const { rerender } = render(<CvUpload onAttached={vi.fn()} />);
    await userEvent.setup().upload(screen.getByLabelText('Your CV'), pdf());
    rerender(<CvUpload onAttached={vi.fn()} locked />);
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove cv.pdf' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Upload CV' })).toBeDisabled();
  });

  it('starts nothing when the lock is taken before the screen has caught up', async () => {
    const lockRef = { current: false };
    render(<CvUpload onAttached={vi.fn()} lockRef={lockRef} />);
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    lockRef.current = true;
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(api.requestUpload).not.toHaveBeenCalled();
    // And a file cannot be swapped in either.
    await user.upload(screen.getByLabelText('Your CV'), pdf('second.pdf'));
    expect(screen.getByText('1 file chosen: cv.pdf')).toBeInTheDocument();
    lockRef.current = false;
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(api.requestUpload).toHaveBeenCalledTimes(1));
  });

  it('still says an interrupted upload was interrupted when nothing else was chosen', async () => {
    let failLate: () => void = () => undefined;
    // Changed setup. A stopped attach is now uncertain, so this stops the stage before it.
    api.confirmUpload.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failLate = () => reject(new DOMException('Cancelled', 'AbortError'));
        }),
    );
    const form = () => <CvUpload onAttached={vi.fn()} onDirtyChange={vi.fn()} />;
    const { rerender } = render(form());
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Your CV'), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(api.confirmUpload).toHaveBeenCalledTimes(1));
    session.changed = true;
    rerender(form());
    failLate();
    expect(await screen.findByText('The upload was interrupted. Try again.')).toBeVisible();
    // It was stopped before the attach, so no CV can be uncertain.
    expect(api.attachCv).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Your CV')).toBeEnabled();
    expect(screen.queryByText(/could not confirm that your CV was saved/)).toBeNull();
  });
});
