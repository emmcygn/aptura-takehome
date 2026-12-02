import { Button } from '@aptura/ui';
import { useId } from 'react';
import { choiceIds, isChoiceItem, makeChoices } from './answers';
import type { Answer, Item } from './delivery-api';

/**
 * One question as a labelled group. Every option is shown, in the order given, and nothing here
 * can tell which one is right.
 */
export function QuestionFields({
  item,
  answer,
  disabled,
  onChange,
}: {
  item: Item;
  answer: Answer | null;
  disabled: boolean;
  onChange: (answer: Answer | null) => void;
}) {
  const group = useId();
  if (!isChoiceItem(item)) {
    return (
      <p role="note">This type of question is not available yet, so it cannot be answered here.</p>
    );
  }
  const chosen = choiceIds(answer);
  const single = item.type === 'single';
  return (
    <fieldset className="min-w-0" disabled={disabled}>
      <legend className="mb-2 text-[1.0625rem] font-medium wrap-anywhere whitespace-pre-wrap">
        {item.prompt}
      </legend>
      <p className="mb-3 text-[0.8125rem] text-ink-muted">
        {single ? 'Choose one answer.' : 'Choose every answer that applies.'}
      </p>
      <div className="flex flex-col gap-2">
        {item.options.map((option) => (
          <label
            key={option.id}
            className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-line px-3.5 py-2.5 transition-colors duration-150 hover:border-control has-checked:border-ink has-checked:bg-subtle has-checked:ring-1 has-checked:ring-ink has-disabled:cursor-not-allowed"
          >
            <input
              type={single ? 'radio' : 'checkbox'}
              name={`${group}-${item.id}`}
              value={option.id}
              checked={chosen.includes(option.id)}
              onChange={(event) => {
                if (single) {
                  onChange(makeChoices([option.id]));
                  return;
                }
                const next = new Set(chosen);
                if (event.target.checked) next.add(option.id);
                else next.delete(option.id);
                onChange(makeChoices(item.options.filter((o) => next.has(o.id)).map((o) => o.id)));
              }}
              className="mt-0.5 size-4 shrink-0 accent-ink"
            />
            <span className="min-w-0 wrap-anywhere whitespace-pre-wrap">{option.text}</span>
          </label>
        ))}
      </div>
      {single && chosen.length > 0 && !disabled && (
        <Button className="mt-2" size="sm" variant="ghost" onClick={() => onChange(null)}>
          Clear my answer
        </Button>
      )}
    </fieldset>
  );
}
