import { describe, expect, it } from 'vitest';
import { readPracticeQuiz, gradePracticeQuiz, publicPracticeQuestions } from './practice-quiz.js';

const content = {
  questions: [
    { id: 'q1', prompt: 'One?', options: ['No', 'Yes'], answer: 1 },
    { id: 'q2', prompt: 'Two?', options: ['Yes', 'No'], answer: 0 },
  ],
};

describe('practice quiz', () => {
  it('never puts the pinned answer key in the question view', () => {
    const quiz = readPracticeQuiz(content);
    expect(quiz).not.toBeNull();
    expect(publicPracticeQuestions(quiz ?? [])).toEqual([
      { id: 'q1', prompt: 'One?', options: ['No', 'Yes'] },
      { id: 'q2', prompt: 'Two?', options: ['Yes', 'No'] },
    ]);
  });

  it('marks omitted answers and uses the pinned pass mark', () => {
    const quiz = readPracticeQuiz(content) ?? [];
    expect(gradePracticeQuiz(quiz, { q1: 1 }, 70)).toEqual({ score: 50, passed: false });
    expect(gradePracticeQuiz(quiz, { q1: 1, q2: 0 }, 70)).toEqual({ score: 100, passed: true });
  });

  it('refuses duplicate question IDs and answer keys outside the options', () => {
    expect(
      readPracticeQuiz({ questions: [content.questions[0], content.questions[0]] }),
    ).toBeNull();
    expect(readPracticeQuiz({ questions: [{ ...content.questions[0], answer: 4 }] })).toBeNull();
  });
});
