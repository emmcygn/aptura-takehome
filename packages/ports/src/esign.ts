export interface ESignPort {
  createEnvelope(a: {
    operationId: string;
    contractId: string;
    html: string;
    signer: { name: string; email: string };
    returnUrl: string;
  }): Promise<{ providerRef: string; signUrl: string }>;
  getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }>;
  cleanup(operationId: string, options: { retainPdfKey: string | null }): Promise<void>;
}
