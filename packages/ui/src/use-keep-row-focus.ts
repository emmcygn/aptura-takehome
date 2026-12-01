import { Component, createElement, createRef, type ReactNode } from 'react';

const controlAttributes = ['data-focus-id', 'href', 'id', 'name', 'aria-label'] as const;

function identifyControl(control: Element): string {
  for (const attribute of controlAttributes) {
    const value = control.getAttribute(attribute);
    if (value) return `${attribute}:${value}`;
  }
  const label = control.textContent?.trim();
  return label ? `text:${label}` : '';
}

function getColumnId(control: Element): string | null {
  return control.closest('[data-column-id]')?.getAttribute('data-column-id') ?? null;
}

type RowFocus = { rowId: string; columnId: string | null; controlId: string };
type RowFocusProps = {
  layout: boolean;
  label: string;
  className: string;
  children: ReactNode;
};

/** Reads focus before React replaces the old layout, while the focused DOM still exists. */
export class KeepRowFocus extends Component<RowFocusProps, object, RowFocus | null> {
  private readonly container = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(previous: RowFocusProps): RowFocus | null {
    const container = this.container.current;
    if (!container || previous.layout === this.props.layout) return null;
    const active = container.ownerDocument.activeElement;
    if (!active) return null;

    // Radix labels the portaled menu with its trigger's ID. Treat menu focus as trigger focus.
    const menu = active.closest('[role="menu"]');
    const triggerId = menu?.getAttribute('aria-labelledby');
    const control = triggerId ? container.ownerDocument.getElementById(triggerId) : active;
    const row = control?.closest('[data-row-id]');
    const rowId = row?.getAttribute('data-row-id');
    if (!control || !row || rowId == null || !container.contains(row)) return null;
    return { rowId, columnId: getColumnId(control), controlId: identifyControl(control) };
  }

  override componentDidUpdate(
    _previous: RowFocusProps,
    _state: object,
    last: RowFocus | null,
  ): void {
    const container = this.container.current;
    if (
      !container ||
      !last ||
      container.ownerDocument.activeElement !== container.ownerDocument.body
    )
      return;

    const row = [...container.querySelectorAll<HTMLElement>('[data-row-id]')].find(
      (element) => element.dataset.rowId === last.rowId,
    );
    if (!row) {
      container.focus();
      return;
    }

    if (last.controlId) {
      const matches = [
        ...row.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, [tabindex], [contenteditable], [data-focus-id]',
        ),
      ].filter(
        (element) =>
          element.closest('[data-row-id]') === row &&
          getColumnId(element) === last.columnId &&
          identifyControl(element) === last.controlId,
      );
      if (matches.length === 1) matches[0]?.focus();
    }
    if (container.ownerDocument.activeElement === container.ownerDocument.body) row.focus();
  }

  override render(): ReactNode {
    const { children, label, className } = this.props;
    return createElement(
      'div',
      { ref: this.container, role: 'group', 'aria-label': label, tabIndex: -1, className },
      children,
    );
  }
}
