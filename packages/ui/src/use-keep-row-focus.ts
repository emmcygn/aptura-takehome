import { Component, createElement, createRef, type ReactNode } from 'react';

const groupSelector = '[data-table-focus-group]';
const rowSelector = '[data-row-id]';

/**
 * The table marks its own controls with `data-table-control`, and custom controls use
 * `data-focus-id`. The prefix keeps the two apart, so a custom ID can never match one of ours.
 * `data-table-control` is internal: only the table may set it. If a custom control sets both,
 * its custom ID wins.
 */
function controlKey(control: Element): string | null {
  const custom = control.getAttribute('data-focus-id');
  if (custom) return `custom:${custom}`;
  const own = control.getAttribute('data-table-control');
  return own ? `table:${own}` : null;
}

function markedControls(row: HTMLElement): HTMLElement[] {
  return [...row.querySelectorAll<HTMLElement>('[data-table-control], [data-focus-id]')].filter(
    (control) => control.closest(rowSelector) === row,
  );
}

function findControls(row: HTMLElement, key: string): HTMLElement[] {
  return markedControls(row).filter((control) => controlKey(control) === key);
}

type RowFocus = { rowId: string; controlKey?: string; finishWatching: () => boolean };
type RowFocusProps = {
  layout: boolean;
  label: string;
  className: string;
  children: ReactNode;
};

/** Reads focus before a commit, while the focused row and any open menu still exist. */
export class KeepRowFocus extends Component<RowFocusProps, object, RowFocus | null> {
  private readonly container = createRef<HTMLDivElement>();
  private warnedAboutDuplicates = false;

  override getSnapshotBeforeUpdate(previous: RowFocusProps): RowFocus | null {
    const container = this.container.current;
    const document = container?.ownerDocument;
    const active = document?.activeElement;
    if (!container || !document || !active) return null;

    // Resolve the current portaled menu's trigger through its Radix ARIA relationship.
    // Only its explicit ID can identify that control across layouts.
    const menu = active.closest('[role="menu"]');
    const triggerId = menu?.getAttribute('aria-labelledby');
    const trigger = triggerId ? document.getElementById(triggerId) : null;
    const control =
      trigger && trigger.getAttribute('aria-controls') === menu?.id ? trigger : active;
    const row = control.closest<HTMLElement>(rowSelector);
    const rowId = row?.dataset.rowId;
    if (!row || rowId === undefined || row.closest(groupSelector) !== container) return null;

    const key = controlKey(control);
    const uniqueKey =
      previous.layout !== this.props.layout && key && findControls(row, key).length === 1
        ? key
        : undefined;

    // A ref or layout effect can move focus and blur again during this commit.
    let focusMoved = false;
    const noteFocus = () => {
      focusMoved = true;
    };
    document.addEventListener('focusin', noteFocus, true);
    return {
      rowId,
      controlKey: uniqueKey,
      finishWatching: () => {
        document.removeEventListener('focusin', noteFocus, true);
        return focusMoved;
      },
    };
  }

  override componentDidMount(): void {
    if (import.meta.env.DEV) this.warnAboutDuplicates();
  }

  override componentDidUpdate(
    previous: RowFocusProps,
    _state: object,
    last: RowFocus | null,
  ): void {
    const focusMoved = last?.finishWatching();
    const container = this.container.current;
    if (container && last && !focusMoved) {
      this.restoreFocus(container, last, previous.layout !== this.props.layout);
    }
    if (import.meta.env.DEV) this.warnAboutDuplicates();
  }

  private restoreFocus(container: HTMLDivElement, last: RowFocus, layoutChanged: boolean): void {
    const document = container.ownerDocument;
    if (document.activeElement !== document.body) return;

    const row = [...container.querySelectorAll<HTMLElement>(rowSelector)].find(
      (candidate) =>
        candidate.dataset.rowId === last.rowId && candidate.closest(groupSelector) === container,
    );
    if (!row) {
      container.focus();
      return;
    }
    if (!layoutChanged) return;

    const matches = last.controlKey ? findControls(row, last.controlKey) : [];
    if (matches.length === 1) matches[0]?.focus();
    if (document.activeElement === document.body) row.focus();
  }

  private warnAboutDuplicates(): void {
    const container = this.container.current;
    if (!container || this.warnedAboutDuplicates) return;

    for (const row of container.querySelectorAll<HTMLElement>(rowSelector)) {
      if (row.closest(groupSelector) !== container) continue;
      const keys = markedControls(row).map(controlKey).filter(Boolean);
      if (new Set(keys).size !== keys.length) {
        this.warnedAboutDuplicates = true;
        console.warn(
          'DataTable found duplicate data-focus-id values. Give each control a unique data-focus-id within its row.',
        );
        return;
      }
    }
  }

  override render(): ReactNode {
    const { children, label, className } = this.props;
    return createElement(
      'div',
      {
        ref: this.container,
        'data-table-focus-group': '',
        role: 'group',
        'aria-label': label,
        tabIndex: -1,
        className,
      },
      children,
    );
  }
}
