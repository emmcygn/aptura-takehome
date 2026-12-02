import { describe, expect, it } from 'vitest';
import { toExpertContent } from './content/quiz.js';
import { toPublishedContent } from './job-quiz-content.js';
import { isPassed, markQuiz } from './marking.js';

const quiz = {
  title: 'Claims accuracy check',
  passMark: 70,
  questions: [1, 2, 3].map((number) => ({
    prompt: `Question ${number}?`,
    options: [
      { text: 'Correct', correct: true },
      { text: 'Wrong', correct: false },
    ],
  })),
};

describe('job quiz grading and expert output', () => {
  it('grades pass and fail on the server', () => {
    const content = toPublishedContent(quiz);
    if (content === null) throw new Error('Valid quiz did not convert');
    const right = Object.fromEntries(
      content.items.map((item) => [
        item.id,
        { type: 'choices' as const, optionIds: item.correctOptionIds },
      ]),
    );
    const wrong = Object.fromEntries(
      content.items.map((item) => [
        item.id,
        { type: 'choices' as const, optionIds: [item.options[1]!.id] },
      ]),
    );
    expect({
      score: markQuiz(content, right),
      passed: isPassed(markQuiz(content, right), 70),
    }).toEqual({ score: 100, passed: true });
    expect({
      score: markQuiz(content, wrong),
      passed: isPassed(markQuiz(content, wrong), 70),
    }).toEqual({ score: 0, passed: false });
  });

  it('never serializes correctness in expert-facing questions', () => {
    const content = toPublishedContent(quiz);
    if (content === null) throw new Error('Valid quiz did not convert');
    const serialized = JSON.stringify(toExpertContent(content));
    expect(serialized).not.toContain('correct');
    expect(serialized).not.toContain('correctOptionIds');
    expect(serialized).not.toContain('"answer"');
  });
});
