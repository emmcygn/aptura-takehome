/** The fewest words a sentence needs, so "Made on … with … of …" doesn't count. */
const MIN_WORDS = 5;

const FIELD = /\{\{[^{}]*\}\}/g;
/** Letters that show as blank, including the two blank hieroglyphs. */
const BLANK_LETTERS = /[\p{Default_Ignorable_Code_Point}\u{13441}\u{13442}]/gu;
const HEADING = /^#{1,6}(?:\s|$)/;
const UNDERLINE = /^(?:=+|-+)$/;
const WORD = /\p{L}+/gu;
const SENTENCE_END = /[.;!?]/;

/**
 * Whether an agreement says something, rather than having only headings, labels
 * and fields. Pass the original saved template, and the same template filled
 * in, before any offer terms are added. Both need real text, so filled-in
 * values can't make up for an empty template.
 *
 * It only looks for one sentence. It can't tell if the agreement is complete.
 */
export function hasAgreementText({
  template,
  filled,
}: {
  template: string;
  filled: string;
}): boolean {
  return hasSentence(template.replace(FIELD, ' ')) && hasSentence(filled);
}

function hasSentence(text: string): boolean {
  return paragraphs(text).some((paragraph) =>
    paragraph
      .split(SENTENCE_END)
      // Nothing ended the last part, so it isn't a sentence.
      .slice(0, -1)
      .some((sentence) => (sentence.match(WORD) ?? []).length >= MIN_WORDS),
  );
}

/** Lines of real text, joined until a blank line, heading or label. */
function paragraphs(text: string): string[] {
  const found: string[] = [];
  let lines: string[] = [];
  const end = () => {
    if (lines.length > 0) found.push(lines.join(' '));
    lines = [];
  };
  for (const raw of text.replace(BLANK_LETTERS, '').split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (UNDERLINE.test(line)) {
      // The line above was its heading.
      lines.pop();
      end();
    } else if (line === '' || line.endsWith(':') || HEADING.test(line)) {
      end();
    } else {
      lines.push(line);
    }
  }
  end();
  return found;
}
