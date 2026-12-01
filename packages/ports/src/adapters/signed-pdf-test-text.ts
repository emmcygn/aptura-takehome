import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';

function streamText(stream: unknown): string {
  if (!(stream instanceof PDFRawStream)) throw new Error('Missing PDF stream');
  return Buffer.from(decodePDFRawStream(stream).decode()).toString('ascii');
}

// Reads the ToUnicode CMap emitted by pdf-lib for the embedded subset, then
// decodes the glyph IDs actually drawn on each page. This is test-only.
export async function readPdfPages(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const fonts = page.node.Resources()?.lookup(PDFName.of('Font'), PDFDict);
    const font = fonts?.values()[0];
    if (!font) throw new Error('Missing embedded font');
    const cmap = doc.context.lookup(font, PDFDict).lookup(PDFName.of('ToUnicode'));
    const glyphs = new Map<string, string>();
    for (const [, id, unicode] of streamText(cmap).matchAll(/^<([\dA-F]{4})> <([\dA-F]+)>$/gim)) {
      if (!id || !unicode) throw new Error('Invalid ToUnicode entry');
      const utf16 = Buffer.from(unicode, 'hex');
      glyphs.set(id, utf16.swap16().toString('utf16le'));
    }
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray() : [contents];
    const operators = streams.map((ref) => streamText(doc.context.lookup(ref))).join('\n');
    const drawn = [...operators.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm\n<([\dA-F]+)> Tj/gi)].map(
      ([, x, y, hex]) => ({
        x: Number(x),
        y: Number(y),
        text: (hex?.match(/.{4}/g) ?? [])
          .map((id) => {
            const value = glyphs.get(id);
            if (value === undefined) throw new Error('Missing glyph mapping');
            return value;
          })
          .join(''),
      }),
    );
    return { drawn, width: page.getWidth(), height: page.getHeight(), subsetSize: glyphs.size };
  });
}

export function normaliseSpaces(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}
