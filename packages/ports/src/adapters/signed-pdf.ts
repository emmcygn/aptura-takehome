import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, type PDFPage, type PDFFont } from 'pdf-lib';

interface ContractText {
  contractId: string;
  /** The saved, merged document, including any already-formatted pay terms. */
  contractText: string;
  signer: { name: string; email: string };
}

export interface SignedPdfInput extends ContractText {
  signedAt: Date;
}

const MAX_INPUT = 128_000;
const MAX_PAGES = 20;
const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 56;
const BODY_SIZE = 11;
const LINE_HEIGHT = 17;
const FIRST_BASELINE = PAGE_HEIGHT - MARGIN - 16;
const LAST_BASELINE = MARGIN + 5;
const WRAP_WIDTH = PAGE_WIDTH - 2 * MARGIN - 8;
const FONT_FEATURES = { liga: false, clig: false, ccmp: false, locl: false };
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const SUPPORTED_SCRIPT =
  /^(?:\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic}|\p{Script=Common}|\p{Script=Inherited})$/u;
const UNSAFE_GLYPH = /[\p{Other}\p{Default_Ignorable_Code_Point}\p{Emoji_Presentation}]/u;
const MARK = /\p{Mark}/u;

class SignedPdfSizeError extends RangeError {}

const sizeError = () => new SignedPdfSizeError('Signed PDF exceeds the size limit');

async function readFont() {
  const bundledFont = new URL('./signed-pdf-font/DejaVuSans.ttf', import.meta.url);
  const bundled = existsSync(bundledFont);
  const resolve = createRequire(import.meta.url).resolve;
  try {
    const [bytes, licence] = await Promise.all([
      readFile(bundled ? bundledFont : resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf')),
      readFile(
        bundled
          ? new URL('./signed-pdf-font/LICENSE', import.meta.url)
          : resolve('dejavu-fonts-ttf/LICENSE'),
      ),
    ]);
    return { bytes, licence, metrics: fontkit.create(bytes) };
  } catch {
    throw new Error('Signed PDF font is unavailable');
  }
}

type FontAssets = Awaited<ReturnType<typeof readFont>>;
let fontAssets: Promise<FontAssets> | undefined;

function getFont(): Promise<FontAssets> {
  fontAssets ??= readFont().catch((error: unknown) => {
    fontAssets = undefined;
    throw error;
  });
  return fontAssets;
}

function codePointLabel(point: number): string {
  return `[U+${point.toString(16).toUpperCase().padStart(4, '0')}]`;
}

function displayText(text: string, { metrics }: FontAssets): string {
  const pieces: string[] = [];
  const source = text.replace(/\r\n?|[\u2028\u2029]/gu, '\n').replace(/\t/g, '    ');
  for (const { segment } of GRAPHEMES.segment(source)) {
    let marks = 0;
    let hasBase = false;
    for (const char of segment) {
      const point = char.codePointAt(0);
      if (point === undefined) continue;
      if (char === '\n') {
        pieces.push(char);
      } else if (
        UNSAFE_GLYPH.test(char) ||
        !SUPPORTED_SCRIPT.test(char) ||
        !metrics.hasGlyphForCodePoint(point) ||
        (MARK.test(char) && (!hasBase || ++marks > 3))
      ) {
        pieces.push(codePointLabel(point));
      } else {
        pieces.push(char);
        hasBase = true;
      }
    }
  }
  return pieces.join('');
}

type Line = { text: string; size: number; y: number };

function layout(input: ContractText, signedAt: string, assets: FontAssets): Line[][] {
  let page: Line[] = [];
  const pages = [page];
  const { metrics } = assets;
  let y = FIRST_BASELINE;
  const width = (text: string, size: number) => {
    let advance = 0;
    for (const char of text) {
      advance += metrics.glyphForCodePoint(char.codePointAt(0)!).advanceWidth;
    }
    return (advance * size) / metrics.unitsPerEm;
  };

  function add(text: string, size: number) {
    if (y < LAST_BASELINE) {
      if (pages.length >= MAX_PAGES) throw sizeError();
      page = [];
      pages.push(page);
      y = FIRST_BASELINE;
    }
    page.push({ text, size, y });
    y -= LINE_HEIGHT;
  }

  function block(source: string, size = BODY_SIZE) {
    for (const paragraph of displayText(source, assets).split('\n')) {
      let line = '';
      let usedWidth = 0;
      for (const [piece] of paragraph.matchAll(/ *[^ ]+| +$/gu)) {
        const pieceWidth = width(piece, size);
        if (usedWidth + pieceWidth <= WRAP_WIDTH) {
          line += piece;
          usedWidth += pieceWidth;
          continue;
        }
        if (line) add(line, size);
        line = '';
        usedWidth = 0;
        for (const { segment } of GRAPHEMES.segment(piece.replace(/^ +/u, ''))) {
          const segmentWidth = width(segment, size);
          if (usedWidth + segmentWidth > WRAP_WIDTH) {
            add(line, size);
            line = '';
            usedWidth = 0;
          }
          line += segment;
          usedWidth += segmentWidth;
        }
      }
      add(line, size);
    }
  }

  block(`Contract ${input.contractId}`, 16);
  y -= 8;
  block(input.contractText);
  y -= 12;
  if (y - 2 * LINE_HEIGHT < LAST_BASELINE) y = 0;
  block('Electronically signed (fake e-sign provider)');
  block(`Signer: ${input.signer.name} <${input.signer.email}>`);
  block(`Signed at: ${signedAt}`);
  return pages;
}

export function checkSignedPdfTextSize(...texts: string[]): void {
  let size = 0;
  for (const text of texts) {
    if (typeof text !== 'string') throw new TypeError('Invalid signed PDF text');
    size += text.length;
    if (size > MAX_INPUT) throw sizeError();
  }
}

/** Validate before persisting a new fake envelope. */
export async function validateSignedPdf(input: ContractText): Promise<void> {
  checkSignedPdfTextSize(
    input.contractId,
    input.contractText,
    input.signer?.name,
    input.signer?.email,
  );
  // The signature time uses tabular digits, so this has the same width as the
  // timestamp rendered for a signature.
  layout(input, '2000-01-01T00:00:00.000Z', await getFont());
}

/**
 * Whether the PDF has room for this agreement, and shows its text and signer
 * without replacing any characters. The PDF still wraps long lines. Throws any
 * other error, such as a missing font.
 */
export async function canShowInSignedPdf(input: ContractText): Promise<boolean> {
  try {
    await validateSignedPdf(input);
  } catch (error) {
    if (error instanceof SignedPdfSizeError) return false;
    throw error;
  }
  const assets = await getFont();
  return [input.contractText, input.signer.name, input.signer.email].every(
    (text) => displayText(text, assets) === text,
  );
}

function drawLine(page: PDFPage, font: PDFFont, { text, size, y }: Line, { metrics }: FontAssets) {
  if (!text) return;
  if (!MARK.test(text)) {
    page.drawText(text, { x: MARGIN, y, size, font });
    return;
  }

  // pdf-lib encodes custom glyphs but does not apply fontkit's mark offsets.
  // Position glyphs on these lines so uncomposed accents sit on their bases.
  const { glyphs, positions } = metrics.layout(text, FONT_FEATURES);
  const scale = size / metrics.unitsPerEm;
  let x = MARGIN;
  for (const [i, glyph] of glyphs.entries()) {
    const position = positions[i]!;
    page.drawText(String.fromCodePoint(...glyph.codePoints), {
      x: x + position.xOffset * scale,
      y: y + position.yOffset * scale,
      size,
      font,
    });
    x += position.xAdvance * scale;
  }
}

export async function renderSignedPdf(input: SignedPdfInput): Promise<Uint8Array> {
  checkSignedPdfTextSize(
    input.contractId,
    input.contractText,
    input.signer?.name,
    input.signer?.email,
  );
  if (!(input.signedAt instanceof Date) || !Number.isFinite(input.signedAt.getTime())) {
    throw new TypeError('Invalid signed PDF timestamp');
  }
  const signedAt = new Date(input.signedAt.getTime());
  return renderPdf(input, signedAt.toISOString(), signedAt);
}

/**
 * The same agreement layout before signing, for a real e-sign provider that
 * collects the signature itself (the DocuSign sandbox adapter).
 */
export async function renderAgreementPdf(
  input: ContractText,
  createdAt: Date = new Date(),
): Promise<Uint8Array> {
  checkSignedPdfTextSize(
    input.contractId,
    input.contractText,
    input.signer?.name,
    input.signer?.email,
  );
  return renderPdf(input, 'not yet signed (signature collected by DocuSign)', createdAt);
}

async function renderPdf(
  input: ContractText,
  signedAtText: string,
  signedAt: Date,
): Promise<Uint8Array> {
  const assets = await getFont();
  const pages = layout(input, signedAtText, assets);
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setCreationDate(signedAt);
  doc.setModificationDate(signedAt);
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(assets.bytes, {
    subset: true,
    customName: 'APTURA+DejaVuSans',
    features: FONT_FEATURES,
  });
  for (const lines of pages) {
    const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    for (const line of lines) drawLine(page, font, line, assets);
  }
  await doc.attach(assets.licence, 'DejaVu-LICENSE.txt', {
    mimeType: 'text/plain',
    description: 'Licence for the embedded DejaVu Sans font',
  });
  return doc.save();
}
