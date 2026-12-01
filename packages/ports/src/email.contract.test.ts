import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { MemoryEmail } from './adapters/memory-email.js';
import { SmtpEmail } from './adapters/smtp-email.js';
import type { EmailPort } from './email.js';
import { MAILPIT_API_URL, testEnv } from './test-env.js';

interface Harness {
  email: EmailPort;
  /** Subjects of mail delivered to `to`. */
  delivered(to: string): Promise<{ subject: string; text: string; html: string }[]>;
}

function memoryHarness(): Harness {
  const email = new MemoryEmail();
  return {
    email,
    delivered: (to) => Promise.resolve(email.sent.filter((m) => m.to === to)),
  };
}

interface MailpitSummary {
  messages: { ID: string; Subject: string }[];
}
interface MailpitMessage {
  Text: string;
  HTML: string;
}

function mailpitHarness(): Harness {
  return {
    email: new SmtpEmail(testEnv()),
    async delivered(to) {
      const search = await fetch(
        `${MAILPIT_API_URL}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`,
      );
      const found = (await search.json()) as MailpitSummary;
      const out: { subject: string; text: string; html: string }[] = [];
      for (const m of found.messages) {
        const full = (await (
          await fetch(`${MAILPIT_API_URL}/api/v1/message/${m.ID}`)
        ).json()) as MailpitMessage;
        out.push({ subject: m.Subject, text: full.Text, html: full.HTML });
      }
      return out;
    },
  };
}

const harnesses: [string, () => Harness][] = [
  ['memory', memoryHarness],
  ['smtp (Mailpit)', mailpitHarness],
];

describe.each(harnesses)('EmailPort contract: %s', (_name, make) => {
  it.each([
    { to: 'person@example.test\r\nBcc: other@example.test' },
    { to: '' },
    { to: 'Empty:;' },
    { to: 'Group: "Last, First" <one@example.test>, two@example.test;' },
    { to: 'one@example.test, two@example.test' },
    { to: 'one@example.test;' },
    { to: 'one@example.test, ' },
    { to: 'person person@example.test' },
    { to: 'one@example.test@two.example.test' },
    { subject: 'subject\nBcc: other@example.test' },
    { messageId: '<id@example.test>\r\nBcc: other@example.test' },
    { messageId: 'not-an-id' },
    { messageId: '<id..part@example.test>' },
  ])('rejects invalid headers %#', async (invalid) => {
    const dial = vi.spyOn(net, 'connect').mockImplementation(() => {
      throw new Error('Invalid messages must be rejected before dialing');
    });
    try {
      const h = make();
      await expect(
        h.email.send({
          to: 'person@example.test',
          subject: 'Welcome',
          text: 'Hello',
          html: '<p>Hello</p>',
          ...invalid,
        }),
      ).resolves.toEqual({ status: 'not_accepted', retryable: false, reason: 'invalid_message' });
      expect(dial).not.toHaveBeenCalled();
    } finally {
      dial.mockRestore();
    }
  });

  it('delivers the message to the recipient', async () => {
    const h = make();
    const to = `contract-${randomUUID()}@example.test`;
    const result = await h.email.send({
      to,
      subject: 'Welcome aboard',
      html: '<p>Hello <b>there</b></p>',
      text: 'Hello there',
      messageId: `<${randomUUID()}@example.test>`,
    });

    expect(result).toEqual({ status: 'accepted' });

    let got = await h.delivered(to);
    for (let i = 0; i < 20 && got.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      got = await h.delivered(to);
    }
    expect(got).toHaveLength(1);
    expect(got[0]?.subject).toBe('Welcome aboard');
    expect(got[0]?.text).toContain('Hello there');
    expect(got[0]?.html).toContain('<b>there</b>');
  });
});

it('lets tests script every memory outcome and records only accepted sends', async () => {
  const accepted = { status: 'accepted' } as const;
  const rejected = { status: 'not_accepted', retryable: true, reason: 'smtp_rejected' } as const;
  const uncertain = { status: 'unknown', retryable: false, reason: 'connection_failed' } as const;
  const email = new MemoryEmail([rejected, uncertain, accepted]);
  const message = {
    to: 'person@example.test',
    subject: 'Welcome',
    text: 'Hello',
    html: '<p>Hello</p>',
    messageId: '<fixed@example.test>',
  };
  expect(
    await Promise.all([email.send(message), email.send(message), email.send(message)]),
  ).toEqual([rejected, uncertain, accepted]);
  expect(email.sent).toEqual([message]);
  await expect(email.send(message)).resolves.toEqual(accepted);
});

it.each([
  '"Last, First" <ok@example.test>',
  '"quoted, mailbox"@example.test',
  'person@jõgeva.ee',
  'é@jõgeva.ee',
])('accepts and records a single supported mailbox in memory (%s)', async (to) => {
  const { email, delivered } = memoryHarness();
  const message = { to, subject: 'Welcome', text: 'Hello', html: '<p>Hello</p>' };
  await expect(email.send(message)).resolves.toEqual({ status: 'accepted' });
  await expect(delivered(to)).resolves.toEqual([message]);
});
