import { CircleUserRound, Menu, X } from 'lucide-react';
import { Dialog as RadixDialog } from 'radix-ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, IconButton } from './button.js';
import { useDensity } from './density.js';
import { overlayStyles } from './dialog.js';
import { DropdownMenu, type MenuItem } from './dropdown-menu.js';
import { BaseLink } from './link.js';
import type { NavEntry } from './nav-tree.js';
import { SideNav, useNavGroups } from './side-nav.js';

export type { NavEntry, NavGroup, NavItem } from './nav-tree.js';

export type UserMenu = {
  name: string;
  /** Shown at the top of the menu, such as an email address. */
  detail?: string;
  items: readonly MenuItem[];
};

export type AppShellProps = {
  productName: string;
  /** A small logo shown before the name in the header. Decorative: the name is the label. */
  logoSrc?: string;
  homeHref: string;
  /** Links, and groups of links that open and close. */
  navItems: readonly NavEntry[];
  /** Where to remember which groups are open. Leave out to forget on reload. */
  navStorageKey?: string;
  userMenu: UserMenu;
  /** Rendered once, at every screen size. */
  notifications?: ReactNode;
  /** Shown below the page on every screen, such as the legal links. */
  footer?: ReactNode;
  children: ReactNode;
};

/** Must match Tailwind's `lg` breakpoint, where the sidebar replaces the menu button. */
const WIDE_SCREEN = '(min-width: 64rem)';

/**
 * The page frame: skip link, header, navigation and main content. Links use the `linkComponent`
 * given to `UiProvider`.
 */
export function AppShell({
  productName,
  logoSrc,
  homeHref,
  navItems,
  navStorageKey,
  userMenu,
  notifications,
  footer,
  children,
}: AppShellProps) {
  const mainRef = useRef<HTMLElement>(null);
  // One state for the sidebar and the phone menu, so both show the same open groups.
  const groups = useNavGroups(navItems, navStorageKey);

  return (
    <div className="min-h-dvh bg-canvas">
      <a
        href="#main-content"
        onClick={(event) => {
          // Move focus without changing the URL, because some routers treat "#" links as navigation.
          event.preventDefault();
          mainRef.current?.focus();
        }}
        className="sr-only z-60 rounded-md bg-ink font-medium text-on-fill focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:px-4 focus:py-2"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-line bg-canvas px-4 lg:px-6">
        <MobileNav
          productName={productName}
          navItems={navItems}
          groups={groups}
          focusMain={() => mainRef.current?.focus()}
        />
        <BaseLink href={homeHref} className="flex min-w-0 items-baseline gap-2.5 rounded-sm">
          {logoSrc && (
            <img
              src={logoSrc}
              alt=""
              width={24}
              height={24}
              className="size-6 self-center rounded-md"
            />
          )}
          <Wordmark productName={productName} />
        </BaseLink>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {notifications}
          <DropdownMenu
            heading={
              <>
                <span className="block font-medium text-ink">{userMenu.name}</span>
                {userMenu.detail}
              </>
            }
            items={userMenu.items}
            trigger={
              <Button variant="ghost" icon={<CircleUserRound aria-hidden="true" />}>
                {/* Hidden by sight on phones, but still the button's name for screen readers. */}
                <span className="max-w-40 truncate max-sm:sr-only">{userMenu.name}</span>
              </Button>
            }
          />
        </div>
      </header>

      <div className="lg:grid lg:grid-cols-[14rem_minmax(0,1fr)]">
        <nav
          aria-label="Main"
          className="sticky top-14 hidden h-[calc(100dvh-3.5rem)] overflow-y-auto border-r border-line px-3 py-5 lg:block"
        >
          <SideNav entries={navItems} open={groups.open} onToggle={groups.toggle} />
        </nav>
        <main
          ref={mainRef}
          id="main-content"
          tabIndex={-1}
          className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-stack px-4 pt-8 pb-16 lg:px-10 lg:pt-10"
        >
          {children}
        </main>
      </div>
      {footer}
    </div>
  );
}

/**
 * "Aptura" in the headline serif, then the product in small sans, like the site's logo and nav.
 * Read out as one name, the same as `productName`.
 */
function Wordmark({ productName }: { productName: string }) {
  const brand = productName.startsWith('Aptura ') ? 'Aptura' : productName;
  const product = productName.slice(brand.length).trim();
  return (
    <>
      <span className="font-heading text-[1.4rem] leading-none tracking-[-0.02em] text-logo">
        {brand}
      </span>
      {product && (
        <>
          {' '}
          <span className="truncate border-l border-line pl-2.5 text-[0.8125rem] font-medium text-ink-muted">
            {product}
          </span>
        </>
      )}
    </>
  );
}

function MobileNav({
  productName,
  navItems,
  groups,
  focusMain,
}: Pick<AppShellProps, 'productName' | 'navItems'> & {
  groups: ReturnType<typeof useNavGroups>;
  focusMain: () => void;
}) {
  const density = useDensity();
  const [open, setOpen] = useState(false);
  // Set when the menu closes because of a link or a wider screen. Otherwise Radix returns focus to
  // the menu button.
  const focusMainNext = useRef(false);

  // The menu button is hidden on wide screens, so an open menu there would trap focus for no
  // reason, and focus could not go back to the button.
  useEffect(() => {
    if (!open || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(WIDE_SCREEN);
    const onChange = (event: { matches: boolean }): void => {
      if (!event.matches) return;
      focusMainNext.current = true;
      setOpen(false);
    };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [open]);

  return (
    <RadixDialog.Root open={open} onOpenChange={setOpen}>
      <RadixDialog.Trigger asChild>
        <IconButton label="Open menu" className="-ml-2 lg:hidden">
          <Menu aria-hidden="true" />
        </IconButton>
      </RadixDialog.Trigger>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={overlayStyles} />
        <RadixDialog.Content
          data-density={density}
          aria-describedby={undefined}
          className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col gap-4 overflow-y-auto border-r border-line bg-canvas p-3 text-ui text-ink outline-none"
          onCloseAutoFocus={(event) => {
            if (!focusMainNext.current) return;
            focusMainNext.current = false;
            event.preventDefault();
            focusMain();
          }}
        >
          <div className="flex items-center justify-between gap-2 pl-3">
            <RadixDialog.Title className="flex min-w-0 items-baseline gap-2.5">
              <Wordmark productName={productName} />
            </RadixDialog.Title>
            <RadixDialog.Close asChild>
              <IconButton label="Close menu">
                <X aria-hidden="true" />
              </IconButton>
            </RadixDialog.Close>
          </div>
          <nav aria-label="Main">
            <SideNav
              entries={navItems}
              open={groups.open}
              onToggle={groups.toggle}
              onChoose={() => {
                focusMainNext.current = true;
                setOpen(false);
              }}
            />
          </nav>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
