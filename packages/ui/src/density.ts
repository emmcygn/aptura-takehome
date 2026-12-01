import { createContext, useContext } from 'react';

/** `comfortable` suits the expert app, `compact` the ops app. */
export type Density = 'comfortable' | 'compact';

export const DensityContext = createContext<Density>('comfortable');

/**
 * Menus, dialogs and toasts render at the end of `<body>`, outside the provider's element, so they
 * set `data-density` on themselves using this.
 */
export function useDensity(): Density {
  return useContext(DensityContext);
}
