import { describe, expect, it } from 'vitest';
import {
  parseTemplateVars,
  renderTemplate,
  TEMPLATE_KEYS,
  TemplateVarsError,
  type TemplateKey,
} from './catalog.js';
import { CONTACT_EMAIL, POSTAL_ADDRESS } from './layout.js';
import { SAMPLE_VARS } from './samples.js';

describe('email templates', () => {
  it('has the nine templates', () => {
    expect([...TEMPLATE_KEYS].sort()).toEqual([
      'assessment.result',
      'expert.call_invite',
      'expert.nudge',
      'expert.reactivation',
      'expert.welcome',
      'offer.sent',
      'outreach.first_touch',
      'payout.sent',
      'project.invited',
    ]);
  });

  describe.each(TEMPLATE_KEYS)('%s', (key: TemplateKey) => {
    const email = renderTemplate(key, SAMPLE_VARS[key]);

    it('renders a plain-text version that matches its snapshot', () => {
      expect(`Subject: ${email.subject}\n\n${email.text}`).toMatchSnapshot();
    });

    it('renders one branded HTML page with the same action link', () => {
      expect(email.html.startsWith('<!doctype html>')).toBe(true);
      expect(email.html).toContain('>aptura</span>');
      expect(email.html).toMatch(
        /<img src="https?:\/\/[^"]+\/brand\/aptura-mark\.png"[^>]* alt="Aptura"/,
      );
      expect(email.html).toContain(POSTAL_ADDRESS);
      const action = /: (https?:\/\/\S+)\n\nSupport and data requests/.exec(email.text)?.[1];
      expect(action).toBeDefined();
      expect(email.html).toContain(`href="${action}"`);
      expect(email.subject.length).toBeLessThanOrEqual(120);
      expect(email.subject).not.toMatch(/[\r\n]/);
    });

    it('says what happened, what to do next, gives a button with a link to copy, and who to ask', () => {
      const parts = email.text.split('\n\n');
      // Greeting, then the one-line headline of what happened.
      expect(parts[1]?.length).toBeGreaterThan(10);
      expect(email.html).toContain('<h1 ');
      expect(email.text).toMatch(/\n\nWhat to do next: \S/);
      expect(email.html).toContain('What to do next:</strong>');
      const action = /: (https?:\/\/\S+)\n\nSupport and data requests/.exec(email.text)?.[1] ?? '';
      // The button and the copy-this-link fallback both carry the same link.
      expect(email.html.split(`href="${action}"`)).toHaveLength(3);
      expect(email.html).toContain('Button not working? Copy this link');
      expect(email.text).toContain(`${CONTACT_EMAIL} is a placeholder and is not monitored`);
      expect(email.html).not.toContain(`mailto:${CONTACT_EMAIL}`);
    });

    it('hosts the logo on the expert site when given its origin', () => {
      const branded = renderTemplate(key, SAMPLE_VARS[key], 'https://expert.example.com/anything');
      expect(branded.html).toContain('src="https://expert.example.com/brand/aptura-mark.png"');
    });

    it('has an unsubscribe footer and RFC 8058 headers only if it is outreach', () => {
      const outreach = key.startsWith('outreach.');
      expect(email.text.includes('unsubscribe')).toBe(outreach);
      expect(email.html.includes('Unsubscribe</a>')).toBe(outreach);
      if (outreach) {
        expect(email.headers).toEqual({
          'List-Unsubscribe': '<http://localhost:4000/unsubscribe/SAMPLE-TOKEN>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        });
      } else {
        expect(email.headers).toBeUndefined();
      }
    });

    it('escapes every value in the HTML', () => {
      const hostile = { ...SAMPLE_VARS[key], firstName: '<script>alert(1)</script>"&' };
      const rendered = renderTemplate(key, hostile);
      expect(rendered.html).not.toContain('<script>');
      expect(rendered.html).toContain('&#60;script&#62;');
      expect(rendered.text).toContain('<script>alert(1)</script>');
    });
  });

  it('refuses missing or wrong vars, naming fields and never values', () => {
    const call = () =>
      parseTemplateVars('payout.sent', {
        ...SAMPLE_VARS['payout.sent'],
        amountMinor: -5,
        invoiceUrl: 'javascript:alert(1)',
      });
    expect(call).toThrow(TemplateVarsError);
    expect(call).toThrow(/amountMinor/);
    expect(call).toThrow(/invoiceUrl/);
    expect(call).not.toThrow(/javascript/);
    expect(() => renderTemplate('no.such_template', {})).toThrow(/template/);
  });

  it('shows the failed assessment wording without a score when none is given', () => {
    const vars: Record<string, unknown> = { ...SAMPLE_VARS['assessment.result'], passed: false };
    delete vars['scorePercent'];
    const email = renderTemplate('assessment.result', vars);
    expect(email.subject).toBe('Your assessment result for Protocol deviation reviewer');
    expect(email.text).not.toContain('Score');
  });
});

describe('role descriptions and returning experts', () => {
  it('describes the role in a project invite, in HTML and plain text alike', () => {
    const email = renderTemplate('project.invited', SAMPLE_VARS['project.invited']);
    for (const line of [
      'ABOUT THE ROLE',
      'Role: Protocol deviation reviewer',
      'Project: Oncology trial protocol review',
      'The work: Review phase II oncology protocols',
      'Field: Oncology, Clinical trials',
      'Time: About 10 hours a week',
      'Starts: 10 January 2027',
      'Ends: 10 March 2027',
      'Pay: £95 per hour',
    ]) {
      expect(email.text).toContain(line);
    }
    expect(email.html).toContain('About the role');
    expect(email.html).toContain('About 10 hours a week');
  });

  it('leaves out every role line whose value is missing', () => {
    const vars = {
      firstName: 'Lena',
      projectName: 'Oncology trial protocol review',
      pay: { rateMinor: 9_500, currency: 'GBP', rateUnit: 'hour' },
      expiresOn: '2026-12-16',
      inviteUrl: 'http://localhost:5173/projects',
    };
    const email = renderTemplate('project.invited', vars);
    expect(email.text).toContain('Project: Oncology trial protocol review');
    expect(email.text).toContain('Pay: £95 per hour');
    for (const label of ['Role:', 'The work:', 'Field:', 'Time:', 'Starts:', 'Ends:']) {
      expect(email.text).not.toContain(label);
      expect(email.html).not.toContain(`>${label.slice(0, -1)}<`);
    }
  });

  it('writes the invite differently for someone who has worked with us before', () => {
    const fresh = renderTemplate('project.invited', SAMPLE_VARS['project.invited']);
    expect(fresh.text).toContain("We'd like you on Oncology trial protocol review.");
    expect(fresh.text).not.toContain('Thanks again');
    const back = renderTemplate('project.invited', {
      ...SAMPLE_VARS['project.invited'],
      pastProjectName: 'Clinical evidence review',
    });
    expect(back.text).toContain('Thanks again for your work on Clinical evidence review.');
  });

  it('thanks a returning expert by their past project and says why they fit', () => {
    const email = renderTemplate('expert.reactivation', SAMPLE_VARS['expert.reactivation']);
    expect(email.subject).toBe('After Clinical evidence review: a new project for you');
    expect(email.text).toContain(
      "Thank you for your work on Clinical evidence review. We'd love you back for Oncology trial protocol review.",
    );
    expect(email.text).toContain(
      'Why you: you know Clinical trials and Oncology; reviewers rated your work on Clinical evidence review among the strongest.',
    );
    const vars: Record<string, unknown> = { ...SAMPLE_VARS['expert.reactivation'] };
    delete vars['pastProjectName'];
    delete vars['fitReasons'];
    const plain = renderTemplate('expert.reactivation', vars);
    expect(plain.subject).toBe('A new project matches your past work');
    expect(plain.text).toContain('needs the same skills you brought last time');
  });
});
