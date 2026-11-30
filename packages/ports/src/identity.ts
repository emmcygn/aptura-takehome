export interface IdentityPort {
  createSession(a: {
    expertId: string;
    returnUrl: string;
  }): Promise<{ providerRef: string; url: string }>;
  getResult(
    providerRef: string,
  ): Promise<{ status: 'pending' | 'approved' | 'rejected'; reason?: string }>;
}
