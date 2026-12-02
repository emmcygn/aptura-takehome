import type { Answer, Item } from './delivery-api';

export const choiceIds = (answer: Answer | null | undefined): string[] =>
  answer?.type === 'choices' ? [...answer.optionIds] : [];

export function isChoiceItem(item: Item): item is Extract<Item, { type: 'single' | 'multiple' }> {
  return item.type === 'single' || item.type === 'multiple';
}

export function makeChoices(ids: readonly string[]): Answer | null {
  return ids.length === 0 ? null : { type: 'choices', optionIds: [...ids] };
}

/** The text of each chosen option, in the order the options are shown. Empty when unanswered. */
export function chosenText(item: Item, answer: Answer | null | undefined): string[] {
  if (!isChoiceItem(item)) return [];
  const chosen = new Set(choiceIds(answer));
  return item.options.filter((option) => chosen.has(option.id)).map((option) => option.text);
}

export function isAnswered(item: Item, answer: Answer | null | undefined) {
  return isChoiceItem(item) && chosenText(item, answer).length > 0;
}
