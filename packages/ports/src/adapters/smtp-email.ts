import { createTransport, type Transporter } from 'nodemailer';
import type { Env } from '@aptura/config';
import type { EmailPort } from '../email.js';

export class SmtpEmail implements EmailPort {
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(env: Pick<Env, 'SMTP_URL' | 'EMAIL_FROM'>) {
    this.transport = createTransport(env.SMTP_URL);
    this.from = env.EMAIL_FROM;
  }

  async send(m: { to: string; subject: string; html: string; text: string }): Promise<void> {
    await this.transport.sendMail({
      from: this.from,
      to: m.to,
      subject: m.subject,
      html: m.html,
      text: m.text,
    });
  }
}
