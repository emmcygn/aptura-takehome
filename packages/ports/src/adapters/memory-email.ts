import {
  isValidEmailMessage,
  type EmailMessage,
  type EmailPort,
  type EmailSendResult,
} from '../email.js';

export type SentEmail = EmailMessage;

/** Collects accepted emails in memory so tests can inspect what would have been sent. */
export class MemoryEmail implements EmailPort {
  readonly sent: SentEmail[] = [];
  private readonly outcomes: readonly EmailSendResult[];
  private nextOutcome = 0;

  /** Consumes scripted results in send order, then accepts subsequent messages. */
  constructor(outcomes: readonly EmailSendResult[] = []) {
    this.outcomes = [...outcomes];
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (!isValidEmailMessage(message)) {
      return { status: 'not_accepted', retryable: false, reason: 'invalid_message' };
    }

    const result = this.outcomes[this.nextOutcome] ?? { status: 'accepted' };
    if (this.nextOutcome < this.outcomes.length) this.nextOutcome++;
    if (result.status === 'accepted') this.sent.push({ ...message });
    return result;
  }
}
