const LABEL = ['SEEDED DEMO DATA. Made-up agreement.', 'Nobody signed this document.', ''];
const MAX_CHARS = 80;
const MAX_LINES = 50;

/** Fills the template from the contract's own saved data. It never guesses a missing value. */
export function fillSeedContract(body: string, mergeData: unknown): string {
  return body.replaceAll(/\{\{([a-z_]+)\}\}/g, (_, field: string) => {
    const value: unknown =
      typeof mergeData === 'object' && mergeData !== null
        ? Object.getOwnPropertyDescriptor(mergeData, field)?.value
        : undefined;
    if (typeof value !== 'string') throw new Error('Seeded contract is missing a value');
    return value;
  });
}

/** Breaks only at spaces, so joining the lines gives back the same words. */
function wrap(line: string): string[] {
  const lines = [''];
  for (const word of line.split(' ')) {
    const last = lines.at(-1) ?? '';
    const next = last === '' ? word : `${last} ${word}`;
    if (next.length <= MAX_CHARS) lines[lines.length - 1] = next;
    else lines.push(word);
  }
  if (lines.some(({ length }) => length > MAX_CHARS)) {
    throw new Error('Seeded contract has a word that does not fit on the page');
  }
  return lines;
}

/**
 * A one-page PDF for a seeded contract. The same text always gives the same
 * bytes, so its hash can be saved first and the file made again later. It's
 * written by hand because this package has no PDF library. It only supports
 * the plain ASCII text the seed uses, and refuses anything else.
 */
export function renderSeedContractPdf(contractText: string): Uint8Array {
  const lines = [...LABEL, ...contractText.split('\n')].flatMap(wrap);
  if (lines.length > MAX_LINES || !/^[\x20-\x7e]*$/.test(lines.join(''))) {
    throw new Error('Seeded contract text does not fit its PDF');
  }
  const drawn = lines.map((line) => `(${line.replaceAll(/[\\()]/g, '\\$&')}) Tj T*`);
  const content = ['BT', '/F1 10 Tf', '14 TL', '50 780 Td', ...drawn, 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R' +
      ' /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
  ];

  // Everything is ASCII, so each character is one byte and lengths are offsets.
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
