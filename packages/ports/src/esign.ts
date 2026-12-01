export interface ESignEnvelopeInput {
  operationId: string;
  contractId: string;
  html: string;
  /** Plain text from the same saved snapshot as html, including formatted pay terms. */
  contractText?: string;
  signer: { name: string; email: string };
  returnUrl: string;
}

export interface ESignPort {
  createEnvelope(a: ESignEnvelopeInput): Promise<{ providerRef: string; signUrl: string }>;
  getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }>;
  cleanup(operationId: string, options: { retainPdfKey: string | null }): Promise<void>;
}
