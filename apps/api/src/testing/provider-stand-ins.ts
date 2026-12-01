import { registerAdapter } from '@aptura/ports';

/** Shape-only registrations for startup tests. No provider requests should be made. */
export function registerProviderStandIns(name: string): void {
  const unexpected = (): Promise<never> => Promise.reject(new Error('Unexpected provider call'));
  registerAdapter('llm', name, () => ({ generateObject: unexpected }));
  registerAdapter('embedding', name, () => ({ dimensions: 1024, embed: unexpected }));
  registerAdapter('transcription', name, () => ({ transcribe: unexpected }));
  registerAdapter('identity', name, () => ({
    createSession: unexpected,
    cleanup: () => Promise.resolve(),
    getResult: () => Promise.resolve({ status: 'pending' }),
  }));
  registerAdapter('esign', name, () => ({
    createEnvelope: unexpected,
    cleanup: () => Promise.resolve(),
    getStatus: () => Promise.resolve({ status: 'sent' }),
  }));
}
