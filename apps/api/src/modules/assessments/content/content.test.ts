import { describe, expect, it } from 'vitest';
import type { AnswerChanges } from '../api-types.js';
import { isPassed, markQuiz } from '../marking.js';
import {
  applyAnswerChanges,
  areValidChanges,
  hasSavedAnswer,
  readContent,
  readSavedAnswers,
  toExpertContent,
  type QuizContent,
} from './quiz.js';

const choose = (...optionIds: string[]) => ({ type: 'choices' as const, optionIds });

const quiz: QuizContent = {
  schemaVersion: 1,
  kind: 'quiz',
  instructions: 'Pick the best answers.',
  items: [
    {
      id: 'one',
      type: 'single',
      prompt: 'Pick one',
      points: 1,
      options: ['a', 'b', 'c'].map((id) => ({ id, text: `Choice ${id}` })),
      correctOptionIds: ['b'],
    },
    {
      id: 'many',
      type: 'multiple',
      prompt: 'Pick two',
      points: 2,
      options: ['a', 'b', 'c'].map((id) => ({ id, text: `Choice ${id}` })),
      correctOptionIds: ['a', 'c'],
    },
  ],
};

describe('quiz content', () => {
  it('reads the current and older shapes, and refuses other kinds and broken keys', () => {
    expect(readContent('quiz', quiz)).toEqual(quiz);
    expect(readContent('written', quiz)).toBeNull();
    expect(readContent('quiz', {})).toBeNull();
    const [first] = quiz.items;
    for (const correctOptionIds of [['missing'], ['a', 'b'], []]) {
      expect(readContent('quiz', { ...quiz, items: [{ ...first, correctOptionIds }] })).toBeNull();
    }
    expect(
      readContent('quiz', {
        questions: [{ id: 'q1', prompt: 'Choose', options: ['One', 'Two'], answer: 1 }],
      })?.items,
    ).toMatchObject([{ id: 'q1', type: 'single', correctOptionIds: ['o2'] }]);
    expect(
      readContent('quiz', {
        questions: [{ id: 'q1', prompt: 'Choose', options: ['One', 'Two'], answer: 2 }],
      }),
    ).toBeNull();
  });

  it('gives experts the same content whatever the correct answers are', () => {
    const other = structuredClone(quiz);
    for (const item of other.items) item.correctOptionIds = ['c'];
    expect(toExpertContent(other)).toEqual(toExpertContent(quiz));
    expect(JSON.stringify(toExpertContent(quiz))).not.toMatch(/correct|points/);
  });

  it('refuses a wrong question, choice, type or number of choices', () => {
    expect(areValidChanges(quiz, { one: choose('a'), many: choose('a', 'b') })).toBe(true);
    expect(areValidChanges(quiz, { one: null, many: choose() })).toBe(true);
    const refused: AnswerChanges[] = [
      { missing: null },
      { one: choose('missing') },
      { one: choose('a', 'b') },
      { many: choose('a', 'a') },
      { one: { type: 'text', text: 'a' } },
    ];
    for (const changes of refused) {
      expect(areValidChanges(quiz, changes)).toBe(false);
    }
  });

  it('keeps answers that were not changed, and removes cleared and empty ones', () => {
    const saved = { one: choose('a'), many: choose('b') };
    expect(applyAnswerChanges(saved, { one: choose('c') })).toEqual({
      one: choose('c'),
      many: choose('b'),
    });
    const cleared = applyAnswerChanges(saved, { one: null, many: choose() });
    expect(cleared).toEqual({});
    expect(hasSavedAnswer(cleared)).toBe(false);
    expect(hasSavedAnswer(saved)).toBe(true);
  });

  it('reads saved answers, but never treats a sample record as a hand-in', () => {
    expect(readSavedAnswers({}, quiz)).toMatchObject({ revision: 0, answers: {} });
    expect(readSavedAnswers({ seeded: true }, quiz)).toBeNull();
    const older = readContent('quiz', {
      questions: [{ id: 'q1', prompt: 'Choose', options: ['One', 'Two'], answer: 1 }],
    });
    const practice = { format: 'practice_quiz_v1', revision: 3, answers: { q1: 1 } };
    expect(readSavedAnswers(practice, older)).toMatchObject({
      revision: 3,
      answers: { q1: choose('o2') },
    });
    expect(readSavedAnswers({ ...practice, answers: { q1: 5 } }, older)).toBeNull();
  });
});

describe('marking', () => {
  it.each([
    [{}, 0],
    [{ one: choose('b') }, 33.33],
    [{ many: choose('c', 'a') }, 66.67],
    [{ many: choose('a') }, 0],
    [{ many: choose('a', 'b', 'c') }, 0],
    [{ one: choose('b'), many: choose('a', 'c') }, 100],
  ])('needs every choice in an answer to match exactly', (answers, score) => {
    expect(markQuiz(quiz, answers)).toBe(score);
  });

  it('compares the rounded score with the pass mark', () => {
    expect(isPassed(66.67, 66.67)).toBe(true);
    expect(isPassed(66.66, 66.67)).toBe(false);
  });
});
