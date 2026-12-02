import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// Our own size names. Without these, tailwind-merge reads `text-ui` as a colour and drops it.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['ui', 'title', 'button', 'label'],
      font: ['heading', 'mono'],
      spacing: ['control', 'control-x', 'cell-x', 'cell-y', 'card', 'stack'],
    },
  },
});

/** Joins class names. When two Tailwind classes clash, the later one wins. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
