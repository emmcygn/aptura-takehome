export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Optional bracketed Message-ID for tracing. Reusing it does not prevent duplicates. */
  messageId?: string;
}

type SmtpFailureReason = 'smtp_rejected' | 'connection_failed' | 'timeout' | 'smtp_failure';

export type EmailSendResult =
  /** The server accepted the message for processing. Delivery is separate. */
  | { status: 'accepted' }
  | { status: 'not_accepted'; retryable: boolean; reason: 'invalid_message' | SmtpFailureReason }
  | {
      status: 'unknown';
      retryable: false;
      reason: Exclude<SmtpFailureReason, 'smtp_rejected'>;
    };

export interface EmailPort {
  send(message: EmailMessage): Promise<EmailSendResult>;
}

const headerControl = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const dotAtomPart = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
const domainLiteral = /^\[[!-Z^-~]*\]$/;

export function isValidEmailMessage(message: EmailMessage): boolean {
  if (
    !message ||
    typeof message.to !== 'string' ||
    !message.to.trim() ||
    headerControl.test(message.to) ||
    typeof message.subject !== 'string' ||
    headerControl.test(message.subject) ||
    typeof message.text !== 'string' ||
    typeof message.html !== 'string'
  ) {
    return false;
  }

  const id = message.messageId;
  if (id === undefined) return true;
  if (
    typeof id !== 'string' ||
    id.length > 986 ||
    headerControl.test(id) ||
    !id.startsWith('<') ||
    !id.endsWith('>')
  ) {
    return false;
  }

  const at = id.indexOf('@');
  if (at < 0) return false;
  const left = id.slice(1, at);
  const right = id.slice(at + 1, -1);
  return (
    left.split('.').every((part) => dotAtomPart.test(part)) &&
    (right.split('.').every((part) => dotAtomPart.test(part)) || domainLiteral.test(right))
  );
}
