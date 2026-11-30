import type { EmailPort } from '../email.js';

export interface SentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** Collects emails in memory so tests can inspect what would have been sent. */
export class MemoryEmail implements EmailPort {
  readonly sent: SentEmail[] = [];

  send(m: SentEmail): Promise<void> {
    this.sent.push({ ...m });
    return Promise.resolve();
  }
}
