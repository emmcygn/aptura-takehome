/** Test helpers. Everything here is made up. */

/** A small, valid PDF with one line of text per entry. An empty page looks like a scan. */
export function textPdf(pages: readonly (readonly string[])[], trailer = ''): Buffer {
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  for (const [index, lines] of pages.entries()) {
    const id = 4 + index * 2;
    const text = lines.map((line) => `(${line.replace(/[\\()]/g, '\\$&')}) Tj T*`).join('\n');
    const stream = lines.length === 0 ? '' : `BT /F1 12 Tf 14 TL 20 800 Td\n${text}\nET`;
    objects[id - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 850] /Contents ${id + 1} 0 R ` +
      '/Resources << /Font << /F1 3 0 R >> >> >>';
    objects[id] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  let body = '%PDF-1.4\n';
  const entries = objects.map((object, index) => {
    const entry = `${String(body.length).padStart(10, '0')} 00000 n \n`;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return entry;
  });
  const start = body.length;
  body +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries.join('')}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\n` +
    `startxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
