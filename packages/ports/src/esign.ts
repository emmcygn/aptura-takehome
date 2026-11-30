export interface ESignPort {
  createEnvelope(a: {
    contractId: string;
    html: string;
    signer: { name: string; email: string };
    returnUrl: string;
  }): Promise<{ providerRef: string; signUrl: string }>;
  getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }>;
}
