import { expect, it } from 'vitest';
import { nextText } from './application-text';

// Swarm minor 2: after ops removed Jonas from a project, he read
// "Our team will add you to a project next."
it('promises no placement to a ready expert, who may just have been removed', () => {
  const text = nextText({ code: 'assign' } as Parameters<typeof nextText>[0], true);
  expect(text).not.toMatch(/will add you/);
  expect(text).toContain('ready for project work');
});
