import { Tooltip } from 'radix-ui';
import type { ReactNode } from 'react';
import { DensityContext, type Density } from './density.js';
import { LinkContext, type LinkComponent } from './link.js';
import { ToastProvider } from './toast.js';

export type UiProviderProps = {
  density?: Density;
  /**
   * The app's router link. Define it once, outside render, so React does not remount every link.
   * Without it, links are plain `<a>` elements.
   */
  linkComponent?: LinkComponent;
  children: ReactNode;
};

/** Wrap the whole app in this once. Tooltips and toasts need it. */
export function UiProvider({ density = 'comfortable', linkComponent, children }: UiProviderProps) {
  const content = (
    <DensityContext value={density}>
      <Tooltip.Provider delayDuration={300}>
        <ToastProvider>
          <div data-density={density} className="text-ui">
            {children}
          </div>
        </ToastProvider>
      </Tooltip.Provider>
    </DensityContext>
  );
  return linkComponent ? <LinkContext value={linkComponent}>{content}</LinkContext> : content;
}
