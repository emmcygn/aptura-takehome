import { describe, expect, it } from 'vitest';
import {
  parseTemplateVars,
  renderTemplate,
  TEMPLATE_KEYS,
  TemplateVarsError,
  type TemplateKey,
} from './catalog.js';
import { POSTAL_ADDRESS } from './layout.js';
import { SAMPLE_VARS } from './samples.js';

describe('email templates', () => {
  it('has the eight templates', () => {
    expect([...TEMPLATE_KEYS].sort()).toEqual([
      'assessment.result',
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
      expect(email.html).toContain('>aptura</td>');
      expect(email.html).toContain(POSTAL_ADDRESS);
      const action = /: (https?:\/\/\S+)\n\n--/.exec(email.text)?.[1];
      expect(action).toBeDefined();
      expect(email.html).toContain(`href="${action}"`);
      expect(email.subject.length).toBeLessThanOrEqual(120);
      expect(email.subject).not.toMatch(/[\r\n]/);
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
