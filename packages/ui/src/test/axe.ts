import axe from 'axe-core';
import { expect } from 'vitest';

/**
 * Runs axe and fails with a readable list of problems.
 * - `color-contrast` needs real layout, which jsdom lacks; `tokens.test.ts` covers contrast.
 * - `region` is about whole pages, so it is off unless the test renders a full page.
 */
export async function expectAccessible(
  target: Element = document.body,
  { fullPage = false }: { fullPage?: boolean } = {},
): Promise<void> {
  const results = await axe.run(target, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: fullPage } },
  });
  const problems = results.violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.html).join(' | ')})`,
  );
  expect(problems).toEqual([]);
}
