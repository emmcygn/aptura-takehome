import { DropdownMenu as RadixMenu } from 'radix-ui';
import { useRef, useState, type ReactElement, type ReactNode } from 'react';
import { cn } from './cn.js';
import { useDensity } from './density.js';
import { BaseLink } from './link.js';

export type MenuItem = {
  /** Must be unique within the menu. */
  label: string;
  icon?: ReactNode;
  tone?: 'default' | 'danger';
  disabled?: boolean;
} & ({ onSelect: () => void; href?: undefined } | { href: string; onSelect?: undefined });

export type DropdownMenuProps = {
  /** One button. It must pass its props and ref on, as `Button` and `IconButton` do. */
  trigger: ReactElement;
  items: readonly MenuItem[];
  /** Text above the items that cannot be selected. */
  heading?: ReactNode;
  align?: 'start' | 'end';
};

const itemStyles =
  'flex min-h-9 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 outline-none select-none data-disabled:cursor-not-allowed data-disabled:text-ink-muted data-highlighted:bg-hover data-highlighted:inset-ring-2 data-highlighted:inset-ring-focus pointer-coarse:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0';

/**
 * A menu of actions and links. An action runs after the menu has closed and focus is back on its
 * button. A dialog opened by the action can then return focus to that button.
 */
export function DropdownMenu({ trigger, items, heading, align = 'end' }: DropdownMenuProps) {
  const density = useDensity();
  const chosen = useRef<(() => void) | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [landmark, setLandmark] = useState<HTMLElement | null>(null);

  return (
    <RadixMenu.Root
      // A modal menu hides the rest of the page from screen readers, but leaves its links and
      // buttons focusable.
      modal={false}
      // Open inside the button's landmark, so screen readers can find the menu that way. Dialogs
      // are outside both landmarks, so their menus open at the end of the page.
      onOpenChange={(open) => {
        if (open) setLandmark(triggerRef.current?.closest<HTMLElement>('main, header') ?? null);
      }}
    >
      <RadixMenu.Trigger ref={triggerRef} asChild>
        {trigger}
      </RadixMenu.Trigger>
      <RadixMenu.Portal container={landmark}>
        <RadixMenu.Content
          data-density={density}
          align={align}
          sideOffset={4}
          collisionPadding={8}
          className="z-50 max-h-(--radix-dropdown-menu-content-available-height) max-w-(--radix-dropdown-menu-content-available-width) min-w-[min(11rem,var(--radix-dropdown-menu-content-available-width))] overflow-y-auto wrap-anywhere rounded-lg border border-line bg-canvas p-1 text-ui text-ink shadow-lift"
          onCloseAutoFocus={() => {
            const action = chosen.current;
            chosen.current = null;
            // Radix moves focus to the button after this handler, so wait for that first.
            if (action) queueMicrotask(action);
          }}
        >
          {heading && (
            <RadixMenu.Label className="mb-1 border-b border-line px-2.5 py-2 text-sm text-ink-muted">
              {heading}
            </RadixMenu.Label>
          )}
          {items.map((item) => {
            const className = cn(itemStyles, item.tone === 'danger' && 'text-danger');
            // Browsers still follow a link marked as disabled, so a disabled link is a plain item.
            return item.href === undefined || item.disabled ? (
              <RadixMenu.Item
                key={item.label}
                disabled={item.disabled}
                className={className}
                onSelect={() => {
                  chosen.current = item.onSelect ?? null;
                }}
              >
                {item.icon}
                {item.label}
              </RadixMenu.Item>
            ) : (
              <RadixMenu.Item key={item.label} asChild>
                <BaseLink href={item.href} className={className}>
                  {item.icon}
                  {item.label}
                </BaseLink>
              </RadixMenu.Item>
            );
          })}
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}
