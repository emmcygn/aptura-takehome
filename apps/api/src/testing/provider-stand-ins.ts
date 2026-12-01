import { registerAdapter } from '@aptura/ports';

/** Shape-only registrations for startup tests. No provider requests should be made. */
export function registerProviderStandIns(name: string): void {
  const unexpected = (): Promise<never> => Promise.reject(new Error('Unexpected provider call'));
  registerAdapter('llm', name, () => ({ generateObject: unexpected }), {
    productionApproved: true,
  });
  registerAdapter('embedding', name, () => ({ dimensions: 1024, embed: unexpected }), {
    productionApproved: true,
  });
  registerAdapter('transcription', name, () => ({ transcribe: unexpected }), {
    productionApproved: true,
  });
  registerAdapter(
    'identity',
    name,
    () => ({
      createSession: unexpected,
      cleanup: () => Promise.resolve(),
      getResult: () => Promise.resolve({ status: 'pending' }),
    }),
    { productionApproved: true },
  );
  registerAdapter(
    'esign',
    name,
    () => ({
      createEnvelope: unexpected,
      cleanup: () => Promise.resolve(),
      getStatus: () => Promise.resolve({ status: 'sent' }),
    }),
    { productionApproved: true },
  );
}
