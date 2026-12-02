import { describe, expect, it } from 'vitest';
import {
  blocksSchema,
  fillHtml,
  fillText,
  renderBlocks,
  SAMPLE_VALUES,
  validateTemplate,
  type Block,
} from './blocks.js';

const footer: Block = { kind: 'footer' };
const ok = (blocks: Block[], subject = 'Hi {{firstName}}') => validateTemplate(subject, blocks);

describe('variable validation', () => {
  it('accepts every variable on the fixed list', () => {
    expect(
      ok([
        {
          kind: 'text',
          text: '{{firstName}} {{fullName}} {{headline}} {{projectName}} {{sourceLabel}}',
        },
        { kind: 'button', label: 'Join', url: '{{inviteLink}}' },
        footer,
      ]),
    ).toEqual([]);
  });

  it('names an unknown variable and where it is', () => {
    expect(ok([{ kind: 'text', text: 'Hi {{first_name}}' }, footer], 'Hi {{nickname}}')).toEqual([
      { block: null, reason: 'unknown_variable', detail: 'nickname' },
      { block: 0, reason: 'unknown_variable', detail: 'first_name' },
    ]);
  });

  it('refuses {{projectName}} when the sequence has no project', () => {
    expect(
      validateTemplate('About {{projectName}}', [footer], { hasProject: false }).map(
        ({ reason }) => reason,
      ),
    ).toEqual(['project_variable_needs_project']);
  });

  it('allows only link variables as a whole button URL', () => {
    expect(ok([{ kind: 'button', label: 'Go', url: '{{firstName}}' }, footer])).toEqual([
      { block: 0, reason: 'bad_url' },
    ]);
    expect(ok([{ kind: 'button', label: 'Go', url: '{{unsubscribeLink}}' }, footer])).toEqual([]);
  });
});

describe('sanitisation', () => {
  it('refuses raw markup, script and event handlers in any field', () => {
    for (const text of [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      'click me onclick="steal()"',
      '<!-- hidden -->',
      '</p><a href="x">',
    ]) {
      expect(ok([{ kind: 'text', text }, footer]).map(({ reason }) => reason)).toContain(
        'markup_not_allowed',
      );
    }
    expect(ok([footer], '<b>bold</b>').map(({ reason }) => reason)).toEqual(['markup_not_allowed']);
  });

  it('allows only http(s) links and https images without credentials', () => {
    const bad = [
      { kind: 'button', label: 'x', url: 'javascript:alert(1)' },
      { kind: 'button', label: 'x', url: 'data:text/html,<script>' },
      { kind: 'button', label: 'x', url: 'https://user:pw@example.com' },
      { kind: 'image', url: 'http://example.com/a.png', alt: 'logo' },
      { kind: 'image', url: 'https://example.com/{{firstName}}.png', alt: 'logo' },
    ] as Block[];
    for (const block of bad) {
      expect(ok([block, footer]).map(({ reason }) => reason)).toContain(
        block.kind === 'button' && block.url.startsWith('data') ? 'markup_not_allowed' : 'bad_url',
      );
    }
    expect(ok([{ kind: 'image', url: 'https://example.com/a.png', alt: 'Logo' }, footer])).toEqual(
      [],
    );
  });

  it('needs exactly one footer, last', () => {
    expect(ok([{ kind: 'text', text: 'Hi' }]).map(({ reason }) => reason)).toEqual([
      'footer_required',
    ]);
    expect(ok([footer, footer]).map(({ reason }) => reason)).toEqual(['footer_required']);
    expect(ok([footer, { kind: 'divider' }])).toEqual([{ block: 0, reason: 'footer_last' }]);
  });

  it('rejects unknown block kinds and extra fields at the schema', () => {
    expect(blocksSchema.safeParse([{ kind: 'html', html: '<p>x</p>' }]).success).toBe(false);
    expect(blocksSchema.safeParse([{ kind: 'text', text: 'x', style: 'color:red' }]).success).toBe(
      false,
    );
  });

  it('escapes variable values, so a name cannot inject markup or more variables', () => {
    const { html, text } = renderBlocks([{ kind: 'text', text: 'Hi {{fullName}}' }, footer]);
    const values = { ...SAMPLE_VALUES, fullName: '<script>x</script> {{inviteLink}} "q"' };
    const filled = fillHtml(html, values);
    expect(filled).toContain('&#60;script&#62;x&#60;/script&#62; {{inviteLink}} &#34;q&#34;');
    expect(filled).not.toContain('<script>');
    expect(fillText(text, values)).toContain('Hi <script>x</script> {{inviteLink}}');
  });

  it('escapes authored text with quotes and ampersands', () => {
    const { html } = renderBlocks([{ kind: 'text', text: 'Fish & "chips"' }, footer]);
    expect(html).toContain('Fish &#38; &#34;chips&#34;');
  });
});

describe('rendering', () => {
  const blocks: Block[] = [
    { kind: 'heading', text: 'Paid review work' },
    { kind: 'text', text: 'Hi {{firstName}},\nshort projects.' },
    { kind: 'button', label: 'Create my profile', url: '{{inviteLink}}' },
    { kind: 'divider' },
    { kind: 'image', url: 'https://example.com/team.png', alt: 'Our team' },
    footer,
  ];

  it('makes a plain-text version of every block, footer included', () => {
    const { text } = renderBlocks(blocks);
    expect(fillText(text, SAMPLE_VALUES)).toBe(
      [
        'Paid review work',
        'Hi Lena,\nshort projects.',
        `Create my profile: ${SAMPLE_VALUES.inviteLink}`,
        '---',
        '[Our team]',
        [
          '--',
          'Aptura Expert Network · 100 Example Street, Suite 0, Springfield, EX 00000',
          'We found your professional details in Conference speakers 2026.',
          `Unsubscribe and we will not email you again: ${SAMPLE_VALUES.unsubscribeLink}`,
        ].join('\n'),
      ].join('\n\n'),
    );
  });

  it('keeps the unsubscribe link and postal address in the HTML footer', () => {
    const html = fillHtml(renderBlocks(blocks).html, SAMPLE_VALUES);
    expect(html).toContain(`href="${SAMPLE_VALUES.unsubscribeLink}"`);
    expect(html).toContain('100 Example Street');
    expect(html).toContain(`href="${SAMPLE_VALUES.inviteLink}"`);
    expect(html).not.toMatch(/\{\{/);
  });
});
