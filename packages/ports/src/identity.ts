export interface IdentityPort {
  createSession(a: {
    operationId: string;
    expertId: string;
    returnUrl: string;
  }): Promise<{ providerRef: string; url: string }>;
  getResult(
    providerRef: string,
  ): Promise<{ status: 'pending' | 'approved' | 'rejected'; reason?: string }>;
  cleanup(operationId: string): Promise<void>;
}

/** A live provider operation already saved different create inputs. */
export class ProviderRequestIdReusedError extends Error {
  readonly reason = 'request_id_reused';

  constructor() {
    super('request_id_reused');
    this.name = 'ProviderRequestIdReusedError';
  }
}
