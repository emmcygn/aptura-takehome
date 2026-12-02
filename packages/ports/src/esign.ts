export interface ESignEnvelopeInput {
  operationId: string;
  contractId: string;
  html: string;
  /** Plain text from the same saved snapshot as html, including formatted pay terms. */
  contractText?: string;
  signer: { name: string; email: string };
  returnUrl: string;
}

/**
 * The agreement's text can't be signed, and sending the same text again won't
 * help. This call saved nothing, but an earlier call with the same operation ID
 * may have, so the caller still needs to clean up.
 */
export class AgreementTextError extends Error {
  readonly reason = 'agreement_text_invalid';

  constructor() {
    super('agreement_text_invalid');
    this.name = 'AgreementTextError';
  }
}

export interface ESignPort {
  createEnvelope(a: ESignEnvelopeInput): Promise<{ providerRef: string; signUrl: string }>;
  getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }>;
  cleanup(operationId: string, options: { retainPdfKey: string | null }): Promise<void>;
}
