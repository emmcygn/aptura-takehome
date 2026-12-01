import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { createRequire } from 'node:module';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});

/**
 * A minimal DataTransfer, which jsdom does not have. It fills a real jsdom FileList, so jsdom's own
 * FormData and form reset work on it. Only jsdom's internal helper can add to a FileList; if jsdom
 * changes it, this throws instead of letting tests pass by accident. The file picker was also
 * checked in a real browser.
 */
function createDataTransferStub(): new () => Pick<DataTransfer, 'files'> {
  const { implForWrapper } = createRequire(import.meta.url)('jsdom/lib/generated/idl/utils.js') as {
    implForWrapper: (wrapper: object) => unknown;
  };

  return class DataTransferStub {
    readonly files: FileList;
    readonly items: { add: (file: File) => void };

    constructor() {
      const input = document.createElement('input');
      input.type = 'file';
      const list = input.files && implForWrapper(input.files);
      if (!input.files || !Array.isArray(list)) {
        throw new Error('jsdom changed how it stores a FileList');
      }
      this.files = input.files;
      this.items = {
        add: (file) => {
          const stored = implForWrapper(file);
          if (!stored) throw new Error('jsdom changed how it stores a File');
          list.push(stored);
        },
      };
    }
  };
}

// Browser features that jsdom does not have. Node-environment tests skip this.
if (typeof window !== 'undefined') {
  if (!('DataTransfer' in globalThis)) {
    Object.defineProperty(globalThis, 'DataTransfer', { value: createDataTransferStub() });
  }

  class ResizeObserverStub implements ResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  window.ResizeObserver ??= ResizeObserverStub;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
}
