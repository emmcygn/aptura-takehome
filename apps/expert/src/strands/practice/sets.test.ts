import { describe, expect, it } from 'vitest';
import { PRACTICE_SETS, scorePractice, selectPracticeSet } from './sets';

describe('practice-set selection', () => {
  it('uses the finance set only when finance is the first domain', () => {
    expect(selectPracticeSet(['finance', 'legal'])).toBe(PRACTICE_SETS.finance);
    expect(selectPracticeSet(['legal', 'finance'])).toBe(PRACTICE_SETS.general);
    expect(selectPracticeSet([])).toBe(PRACTICE_SETS.general);
    expect(PRACTICE_SETS.finance.items).toHaveLength(5);
    expect(PRACTICE_SETS.general.items).toHaveLength(5);
  });
});

describe('practice scoring', () => {
  it('counts only answers that match the reviewer verdict', () => {
    const items = PRACTICE_SETS.finance.items;
    const answers = Object.fromEntries(
      items.map((item, index) => [
        item.id,
        index === 2 ? !item.modelWouldFail : item.modelWouldFail,
      ]),
    );
    expect(scorePractice(items, answers)).toBe(4);
  });

  it('does not count unanswered items', () => {
    expect(scorePractice(PRACTICE_SETS.general.items, {})).toBe(0);
  });
});
