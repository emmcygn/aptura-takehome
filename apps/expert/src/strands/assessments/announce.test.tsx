// @vitest-environment jsdom
/*
 * The notice is announced through one status element that is on the page before any notice exists.
 * Only its text changes. A second problem clears the text and puts it back in a later update, so it
 * is announced again. Strict Mode, a hidden page and another page do not announce it again. What a
 * real screen reader says is a browser check: this only shows the DOM changes it relies on.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Activity, StrictMode, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import { noteLostAnswers } from './lost-answers';
import { currentScope, minePage, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const raise = () => act(async () => noteLostAnswers(currentScope() as never, 'account-1'));
const ANNOUNCED = /notice about unsaved answers/i;

beforeEach(() => {
  resetKit();
  rpc.assessments.delivery.listMine.query.mockResolvedValue(minePage());
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Records every time the text of the element is put in, or taken out. */
function watch(node: Element) {
  const log: Array<'added' | 'removed'> = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.addedNodes.length > 0) log.push('added');
      if (record.removedNodes.length > 0) log.push('removed');
    }
  });
  observer.observe(node, { childList: true, characterData: true, subtree: true });
  return {
    log,
    flush: () => {
      for (const record of observer.takeRecords()) {
        if (record.addedNodes.length > 0) log.push('added');
        if (record.removedNodes.length > 0) log.push('removed');
      }
    },
  };
}

describe('the announcement', () => {
  it('is one element that is there before any notice, and only its text changes', async () => {
    renderPage(<Assessments />);
    await later(0);
    const status = screen.getByTestId('lost-announcement');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();
    await raise();
    await later(0);
    expect(screen.getByTestId('lost-announcement')).toBe(status);
    expect(status).toHaveTextContent(ANNOUNCED);
  });

  it('clears the text and puts it back for a second problem, so it is read again', async () => {
    renderPage(<Assessments />);
    await later(0);
    const status = screen.getByTestId('lost-announcement');
    await raise();
    await later(0);
    const watcher = watch(status);
    await raise();
    await later(0);
    watcher.flush();
    expect(screen.getByTestId('lost-announcement')).toBe(status);
    expect(status).toHaveTextContent(ANNOUNCED);
    expect(watcher.log).toEqual(['removed', 'added']);
  });

  it('is gone after Dismiss, so a screen reader cannot find old text', async () => {
    renderPage(<Assessments />);
    await later(0);
    await raise();
    await later(0);
    expect(screen.getByTestId('lost-announcement')).toHaveTextContent(ANNOUNCED);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    expect(screen.getByTestId('lost-announcement')).toBeEmptyDOMElement();
  });

  it('puts the text in exactly once for a problem after Dismiss', async () => {
    renderPage(<Assessments />);
    await later(0);
    await raise();
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    const status = screen.getByTestId('lost-announcement');
    const watcher = watch(status);
    await raise();
    await later(0);
    watcher.flush();
    expect(status).toHaveTextContent(ANNOUNCED);
    expect(watcher.log).toEqual(['added']);
  });

  it('is put in once under Strict Mode, with the notice there before the page mounts', async () => {
    // The notice is raised first, and the whole document is watched from before the page mounts,
    // so the repeated mount effects of Strict Mode are inside what is counted.
    await raise();
    let announced = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          // Only the text itself being put in counts, not an element that happens to contain it.
          if (node.nodeType === Node.TEXT_NODE && ANNOUNCED.test(node.textContent ?? '')) {
            announced += 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    renderPage(
      <StrictMode>
        <Assessments />
      </StrictMode>,
    );
    await later(0);
    await later(1_000);
    observer.disconnect();
    expect(screen.getByTestId('lost-announcement')).toHaveTextContent(ANNOUNCED);
    expect(announced).toBe(1);
  });

  it('is not put in again on another page, or when a hidden page is shown', async () => {
    function Switch({ children }: { children: ReactNode }) {
      const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
      return (
        <>
          <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
          <Activity mode={mode}>{children}</Activity>
        </>
      );
    }
    const first = renderPage(
      <Switch>
        <Assessments />
      </Switch>,
    );
    await later(0);
    await raise();
    await later(0);
    const status = screen.getByTestId('lost-announcement');
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    const watcher = watch(status);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    watcher.flush();
    expect(watcher.log).not.toContain('added');
    first.unmount();
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByTestId('lost-announcement')).toBeEmptyDOMElement();
  });
});
