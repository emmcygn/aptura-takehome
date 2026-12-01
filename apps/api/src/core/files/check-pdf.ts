import { inflateSync } from 'node:zlib';

export class EncryptedPdfError extends Error {}

class RecoverableXrefError extends Error {}

const MAX_PDF_ENTRIES = 100_000;
const MAX_PDF_SECTIONS = 32;
const MAX_PDF_PADDING = 1024;
const MAX_DICTIONARY_BYTES = 64 * 1024;
const PDF_NUL = String.fromCharCode(0);
const PDF_SPACE = PDF_NUL + '\t\n\f\r ';

type PdfEntry = { generation: number; offset: number } | { stream: number; index: number } | null;
type XrefSection = { trailer: Map<string, PdfValue>; entries: Map<number, PdfEntry> };
type StreamBounds = { dictionary: Map<string, PdfValue>; start: number; size: number };
type UnpackStream = (offset: number, recovered?: StreamBounds) => ReturnType<typeof readPdfStream>;

export function pdfHeader(body: Buffer) {
  const match = /%PDF-(?:1\.[0-7]|2\.0)[ \t]*(?:\r\n?|\n)/.exec(
    body.toString('latin1', 0, MAX_PDF_PADDING + 16),
  );
  return match !== null && match.index <= MAX_PDF_PADDING ? match : null;
}

export function isPdf(body: Buffer): boolean {
  const header = pdfHeader(body);
  if (header === null) return false;
  const start = header.index + header[0].length;
  const tailStart = Math.max(0, body.length - MAX_PDF_PADDING - 64);
  const tail = body.toString('latin1', tailStart).replaceAll(PDF_NUL, ' ');
  const eof = /(?:^|[\r\n])%%EOF(?=[\t\n\f\r ]|$)/g;
  let last: RegExpExecArray | undefined;
  for (const marker of tail.matchAll(eof)) last = marker;
  if (last !== undefined && tail.length - last.index - last[0].length > MAX_PDF_PADDING)
    return false;
  const end = last === undefined ? body.length : tailStart + last.index;
  const footer = /[\r\n]startxref[ \t]*[\r\n]+([0-9]{1,10})[ \t\r\n]*$/.exec(
    last === undefined ? tail : tail.slice(0, last.index),
  );
  if (last === undefined && footer === null && body.lastIndexOf('%%EOF') >= 0) return false;
  const first = footer === null ? undefined : Number(footer[1]);
  const bias = first !== undefined && isXrefAt(body, first) ? 0 : header.index;
  const entries = new Map<number, PdfEntry>();
  let remaining = 8 * 1024 * 1024;
  const resolveLength = (ref: string): number | undefined => {
    const [id = -1, generation] = ref.split(':').map(Number);
    const entry = entries.get(id);
    if (!entry || !('offset' in entry) || entry.generation !== generation) return undefined;
    const offset = entry.offset + bias;
    const header = pdfObjectHeader(body, offset);
    if (header?.ref !== ref) return undefined;
    const scalar = body.toString('latin1', header.end, Math.min(end, header.end + 128));
    return pdfScalar(scalar);
  };
  const unpack: UnpackStream = (offset, recovered) => {
    const stream =
      recovered === undefined
        ? readPdfStream(body, offset, end, remaining, resolveLength)
        : decodePdfStream(
            body.subarray(recovered.start, recovered.start + recovered.size),
            recovered.dictionary,
            remaining,
          );
    remaining -= stream.work;
    return stream;
  };

  try {
    if (first === undefined) throw new RecoverableXrefError();
    return readCrossReferences(body, start, end, first, bias, entries, unpack);
  } catch (error) {
    if (!(error instanceof RecoverableXrefError)) throw error;
    return recoverPdf(body, start, end, header.index, unpack);
  }
}

function pdfScalar(source: string): number | undefined {
  return pdfInteger(
    new RegExp(String.raw`^[${PDF_SPACE}]*(\+?\d{1,10})[${PDF_SPACE}]+endobj\b`).exec(source)?.[1],
  );
}

function entryBudget() {
  let remaining = MAX_PDF_ENTRIES;
  return (count: number) => {
    remaining -= count;
    if (remaining < 0) throw new Error('PDF reference limit');
  };
}

function readCrossReferences(
  body: Buffer,
  start: number,
  end: number,
  first: number,
  bias: number,
  entries: Map<number, PdfEntry>,
  unpack: UnpackStream,
): boolean {
  const seen = new Set<number>();
  const spendEntries = entryBudget();
  const visit = (pointer: number): number => {
    const offset = pointer + bias;
    if (seen.size >= MAX_PDF_SECTIONS || seen.has(offset))
      throw new Error('Invalid PDF cross-reference chain');
    if (offset < start || offset >= end) throw new RecoverableXrefError();
    seen.add(offset);
    return offset;
  };
  let pointer: number | undefined = first;
  let root: PdfValue | undefined;
  let wrongOffset = false;
  while (pointer !== undefined) {
    const offset = visit(pointer);
    const classic = body.toString('latin1', offset, offset + 4) === 'xref';
    if (!classic) {
      const metadata = pdfObjectDictionary(body, end, offset)?.dictionary;
      if (metadata?.get('/Type') !== '/XRef') throw new RecoverableXrefError();
      rejectEncrypted(metadata);
    }
    const section = classic
      ? readClassicXref(body, offset, end, spendEntries)
      : readStreamXref(unpack(offset), spendEntries);
    const { trailer } = section;
    const hybrid = optionalPdfInteger(trailer, '/XRefStm');
    if (hybrid !== undefined) {
      if (!classic || hybrid === 0) throw new Error('Invalid supplemental PDF cross-reference');
      const supplemental = readStreamXref(unpack(visit(hybrid)), spendEntries);
      // Entries in the supplemental stream supersede the table's compatibility entries.
      for (const [id, entry] of supplemental.entries) section.entries.set(id, entry);
    }
    rejectEncrypted(trailer);
    root ??= trailer.get('/Root');
    for (const [id, entry] of section.entries) {
      if (entry !== null && 'offset' in entry) {
        const position = entry.offset + bias;
        if (
          position < start ||
          position >= end ||
          pdfObjectHeader(body, position)?.ref !== id + ':' + entry.generation
        )
          wrongOffset = true;
      }
      // Free entries also mask older objects, regardless of their generation.
      if (!entries.has(id)) entries.set(id, entry);
    }
    pointer = optionalPdfInteger(trailer, '/Prev');
  }
  if (wrongOffset || root === undefined) throw new RecoverableXrefError();
  if (!isPdfReference(root)) return false;

  const objectStreams = new Map<number, ReturnType<typeof readObjectStream>>();
  return hasPdfPages(root, (ref) => {
    const [id, generation] = ref.split(':').map(Number);
    if (id === undefined) return undefined;
    const entry = entries.get(id);
    if (entry === undefined) throw new RecoverableXrefError();
    if (entry === null) return undefined;
    if ('offset' in entry) {
      if (generation !== entry.generation) throw new RecoverableXrefError();
      return readPdfObject(body, end, entry.offset + bias);
    }
    if (generation !== 0) return undefined;
    let stream = objectStreams.get(entry.stream);
    if (stream === undefined) {
      const location = entries.get(entry.stream);
      if (location === undefined) throw new RecoverableXrefError();
      if (!location || !('offset' in location) || location.generation !== 0) return undefined;
      stream = readObjectStream(unpack(location.offset + bias));
      objectStreams.set(entry.stream, stream);
    }
    const object = stream.objects[entry.index];
    if (object?.id !== id) throw new RecoverableXrefError();
    return objectStreamDictionary(stream, entry.index);
  });
}

type RecoveredObject = {
  generation: number;
  position: number;
  bounds?: readonly [number, number];
  compressed?: { stream: ReturnType<typeof readObjectStream>; index: number };
  scalar?: number | undefined;
};

const MAX_LENGTH_CANDIDATES_PER_REF = 8;
const MAX_LENGTH_CANDIDATES = 16_384;

type LengthCandidate = { position: number; size: number; verified?: boolean; used?: boolean };

function scanLengthCandidates(source: string) {
  // This pre-scan only proposes byte offsets. The structural scan must still
  // see the selected scalar as a top-level object outside strings and streams.
  const scalar = new RegExp(
    String.raw`(?<![^${PDF_SPACE}])(\d{1,10})[${PDF_SPACE}]{1,64}(\d{1,5})[${PDF_SPACE}]{1,64}obj[${PDF_SPACE}]{1,128}(\+?\d{1,10})[${PDF_SPACE}]{1,128}endobj`,
    'g',
  );
  const candidates = new Map<string, LengthCandidate[]>();
  let count = 0;
  for (const match of source.matchAll(scalar)) {
    if (!isPdfTokenBoundary(source, match.index + match[0].length)) continue;
    const ref = Number(match[1]) + ':' + Number(match[2]);
    const list = candidates.get(ref) ?? [];
    if (list.length < MAX_LENGTH_CANDIDATES_PER_REF) {
      if (++count > MAX_LENGTH_CANDIDATES) throw new Error('PDF length candidate limit');
      list.push({ position: match.index, size: Number(match[3]) });
      candidates.set(ref, list);
    }
  }
  return candidates;
}

function recoverPdf(
  body: Buffer,
  start: number,
  end: number,
  headerOffset: number,
  unpack: UnpackStream,
): boolean {
  const source = body.toString('latin1', 0, end);
  const objects = new Map<number, RecoveredObject>();
  const streamEntries = new Map<number, Map<number, PdfEntry>>();
  const sectionsToApply: (
    | { position: number; table: XrefSection }
    | {
        position: number;
        stream: Omit<StreamBounds, 'dictionary'>;
        bounds: readonly [number, number];
        xref: boolean;
      }
  )[] = [];
  let candidates: Map<string, LengthCandidate[]> | undefined;
  const dictionaryFor = (object: RecoveredObject) => {
    if (object.compressed !== undefined) {
      return objectStreamDictionary(object.compressed.stream, object.compressed.index, true);
    }
    const bounds = object.bounds;
    return bounds === undefined ? undefined : recoveryDictionary(source, ...bounds);
  };
  const spendObjects = entryBudget();
  const spendReferences = entryBudget();
  let sections = 0;
  let root: PdfValue | undefined;
  const spendSection = () => {
    if (++sections > MAX_PDF_SECTIONS) throw new Error('PDF cross-reference limit');
  };
  const resolveLength = (ref: string) => {
    const [id = -1, generation] = ref.split(':').map(Number);
    const object = objects.get(id);
    return object?.generation === generation ? object?.scalar : undefined;
  };
  const applyXref = (position: number, { trailer, entries }: XrefSection) => {
    const supplemental = pdfInteger(trailer.get('/XRefStm'));
    const supplementalEntries =
      supplemental === undefined
        ? undefined
        : (streamEntries.get(supplemental) ?? streamEntries.get(supplemental + headerOffset));
    for (const [id, entry] of entries) {
      if (
        entry === null &&
        !supplementalEntries?.has(id) &&
        (objects.get(id)?.position ?? Infinity) < position
      )
        objects.delete(id);
    }
  };

  function streamLength(ref: string, dataStart: number) {
    const known = resolveLength(ref);
    if (known !== undefined && pdfStreamEnd(source, dataStart, known) !== undefined) return known;

    const list = (candidates ??= scanLengthCandidates(source)).get(ref);
    let selected: LengthCandidate | undefined;
    // Prefer the furthest verified end marker so embedded marker text cannot
    // truncate a stream with a legitimate later length.
    for (const candidate of list ?? []) {
      if (
        (selected === undefined || candidate.size > selected.size) &&
        pdfStreamEnd(source, dataStart, candidate.size) !== undefined
      )
        selected = candidate;
    }
    if (selected !== undefined) selected.used = true;
    return selected?.size;
  }

  const lexer = pdfLexer(source);
  let cursor = start;
  while ((cursor = skipPdfSpace(source, cursor)) < end) {
    const token = lexer.at(cursor);
    if (token.value === 'xref') {
      spendSection();
      try {
        const section = readClassicXref(body, cursor, end, spendReferences, true);
        rejectEncrypted(section.trailer);
        root = section.trailer.get('/Root') ?? root;
        sectionsToApply.push({ position: cursor, table: section });
        cursor = section.end;
        continue;
      } catch (error) {
        if (!(error instanceof RecoverableXrefError)) throw error;
      }
    }
    if (token.value === 'trailer') {
      spendSection();
      const begin = skipPdfSpace(source, token.end);
      cursor = lexer.valueEnd(begin);
      const trailer = recoveryDictionary(source, begin, cursor);
      if (trailer !== undefined) {
        rejectEncrypted(trailer);
        root = trailer.get('/Root') ?? root;
      }
      continue;
    }

    const header = /^\d{1,10}$/.test(token.value) ? pdfObjectHeader(body, cursor) : undefined;
    if (header === undefined) {
      cursor = lexer.valueEnd(cursor);
      continue;
    }
    spendObjects(1);
    const [id = 0, generation = 0] = header.ref.split(':').map(Number);
    if (id === 0 || generation > 65535) throw new Error('Invalid PDF object identifier');

    const begin = skipPdfSpace(source, header.end);
    const valueEnd = lexer.valueEnd(begin);
    let next = lexer.at(skipPdfSpace(source, valueEnd));
    // An indirect object can itself contain an indirect reference.
    if (/^\d{1,10}$/.test(source.slice(begin, valueEnd)) && /^\d{1,5}$/.test(next.value)) {
      const reference = lexer.at(skipPdfSpace(source, next.end));
      if (reference.value === 'R') next = lexer.at(skipPdfSpace(source, reference.end));
    }

    const position = cursor;
    if (next.value === 'stream') {
      const dictionary = recoveryDictionary(source, begin, valueEnd);
      const dataStart = pdfStreamStart(source, next.end);
      const length = dictionary?.get('/Length');
      const size =
        dataStart === undefined
          ? undefined
          : isPdfReference(length)
            ? streamLength(length, dataStart)
            : pdfInteger(length);
      const stop =
        dataStart === undefined || size === undefined
          ? undefined
          : pdfStreamEnd(source, dataStart, size, !isPdfReference(length));
      if (stop === undefined || dataStart === undefined || size === undefined)
        throw new Error('Indeterminate PDF stream boundary');
      cursor = stop;
      objects.set(id, { generation, position });
      const type = dictionary?.get('/Type');
      if (dictionary !== undefined && (type === '/XRef' || type === '/ObjStm')) {
        if (type === '/XRef') {
          spendSection();
          rejectEncrypted(dictionary);
          root = dictionary.get('/Root') ?? root;
        }
        sectionsToApply.push({
          position,
          stream: { start: dataStart, size },
          bounds: [begin, valueEnd],
          xref: type === '/XRef',
        });
      }
    } else {
      if (next.value !== 'endobj') throw new Error('Unterminated PDF object');
      cursor = next.end;
      const scalar = valueEnd - begin <= 11 ? pdfInteger(source.slice(begin, valueEnd)) : undefined;
      const lengthCandidate =
        scalar === undefined
          ? undefined
          : candidates?.get(header.ref)?.find((entry) => entry.position === position);
      if (lengthCandidate !== undefined) lengthCandidate.verified = true;
      objects.set(id, { generation, position, bounds: [begin, valueEnd], scalar });
    }
  }

  for (const list of candidates?.values() ?? []) {
    if (
      list.some(
        ({ size, used }) => used && !list.some((other) => other.size === size && other.verified),
      )
    )
      throw new Error('Unverified PDF stream length');
  }

  // Check all visible trailers before decoding potentially encrypted streams.
  // Apply structural streams and free entries in physical revision order.
  for (const section of sectionsToApply) {
    const { position } = section;
    if ('table' in section) {
      applyXref(position, section.table);
      continue;
    }
    const dictionary = recoveryDictionary(source, ...section.bounds);
    if (dictionary === undefined) throw new Error('Missing PDF stream dictionary');
    const decoded = unpack(position, { ...section.stream, dictionary });
    if (section.xref) {
      try {
        const xref = readStreamXref(decoded, spendReferences);
        streamEntries.set(position, xref.entries);
        applyXref(position, xref);
      } catch (error) {
        if (!(error instanceof RecoverableXrefError)) throw error;
      }
    } else {
      const stream = readObjectStream(decoded);
      spendObjects(stream.objects.length);
      stream.objects.forEach((entry, index) => {
        if ((objects.get(entry.id)?.position ?? -1) <= position)
          objects.set(entry.id, { generation: 0, position, compressed: { stream, index } });
      });
    }
  }

  if (root === undefined) {
    let latest = -1;
    for (const [id, object] of objects) {
      if (object.position >= latest && dictionaryFor(object)?.get('/Type') === '/Catalog') {
        latest = object.position;
        root = id + ':' + object.generation;
      }
    }
  }
  return (
    isPdfReference(root) &&
    hasPdfPages(root, (ref) => {
      const [id = -1, generation] = ref.split(':').map(Number);
      const object = objects.get(id);
      return object !== undefined && object.generation === generation
        ? dictionaryFor(object)
        : undefined;
    })
  );
}

function recoveryDictionary(source: string, start: number, end: number) {
  if (!source.startsWith('<<', start) || end - start > MAX_DICTIONARY_BYTES) return undefined;
  return pdfDictionary(source.slice(start, end), false, true)?.dictionary;
}

function pdfLexer(source: string) {
  const token = new RegExp(
    String.raw`<<|>>|<[^<>]*>|[()[\]{}<>]|\/?[^${PDF_SPACE}()<>[\]{}%/]+|\/`,
    'y',
  );
  const at = (start: number) => {
    token.lastIndex = start;
    const value = token.exec(source)?.[0];
    if (value === undefined) throw new Error('Invalid PDF token');
    let end = token.lastIndex;
    if (value === '(') {
      let depth = 1;
      while (depth !== 0 && end < source.length) {
        const ch = source[end++];
        if (ch === '\\') end++;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (depth > 32) throw new Error('PDF string nesting limit');
      }
      if (depth !== 0) throw new Error('Unterminated PDF string');
    }
    return { value, end };
  };
  const valueEnd = (start: number, depth = 0): number => {
    if (depth > 32) throw new Error('PDF nesting limit');
    const opening = at(start);
    const close = opening.value === '<<' ? '>>' : opening.value === '[' ? ']' : undefined;
    if (close === undefined) return opening.end;
    let cursor = skipPdfSpace(source, opening.end);
    while (!source.startsWith(close, cursor)) {
      cursor = skipPdfSpace(source, valueEnd(cursor, depth + 1));
    }
    return cursor + close.length;
  };
  return { at, valueEnd };
}

function pdfStreamStart(source: string, afterStream: number) {
  const newline = /\r\n?|\n/y;
  newline.lastIndex = afterStream;
  return newline.test(source) ? newline.lastIndex : undefined;
}

const directStreamStop = new RegExp(`[${PDF_SPACE}]{0,32}endstream`, 'y');
const indirectStreamStop = /(?:\r\n?|\n)?endstream/y;

function pdfStreamEnd(source: string, start: number, size: number, directLength = false) {
  // A declared direct length can be followed by bounded whitespace padding.
  // For speculative indirect lengths, require the stricter closing marker.
  const stop = directLength ? directStreamStop : indirectStreamStop;
  stop.lastIndex = start + size;
  if (!stop.test(source) || !isPdfTokenBoundary(source, stop.lastIndex)) return undefined;
  const closing = skipPdfSpace(source, stop.lastIndex);
  return endObjectAt(source, closing) ? closing + 'endobj'.length : undefined;
}

function rejectEncrypted(trailer: Map<string, PdfValue>): void {
  if (trailer.has('/Encrypt') && trailer.get('/Encrypt') !== 'null') throw new EncryptedPdfError();
}

function isXrefAt(body: Buffer, offset: number): boolean {
  return (
    offset < body.length &&
    (body.toString('latin1', offset, offset + 4) === 'xref' ||
      pdfObjectHeader(body, offset) !== undefined)
  );
}

function pdfObjectHeader(body: Buffer, offset: number) {
  const header = /^(\d{1,10})[ \t\r\n]+(\d{1,5})[ \t\r\n]+obj(?=[\t\n\f\r ()<>[\]/%])/.exec(
    body.toString('latin1', offset, offset + 64).replaceAll(PDF_NUL, ' '),
  );
  return header === null
    ? undefined
    : { ref: Number(header[1]) + ':' + Number(header[2]), end: offset + header[0].length };
}

function readClassicXref(
  body: Buffer,
  offset: number,
  end: number,
  spend: (count: number) => void,
  recovery = false,
): XrefSection & { end: number } {
  const source = body.toString(
    'latin1',
    offset,
    Math.min(end, offset + MAX_PDF_ENTRIES * 24 + MAX_DICTIONARY_BYTES),
  );
  const line = /([^\r\n]*)(?:\r\n?|\n|$)/y;
  const nextLine = () => line.exec(source)?.[1];
  if (nextLine()?.trimEnd() !== 'xref') throw new RecoverableXrefError();
  const entries = new Map<number, PdfEntry>();
  while (line.lastIndex < source.length) {
    const lineStart = line.lastIndex;
    const current = nextLine();
    const trailerStart = /^trailer(?=[ \t]|<<|$)/.exec(current ?? '');
    if (trailerStart !== null) {
      const start = lineStart + trailerStart[0].length;
      const result = pdfDictionary(
        source.slice(start, start + MAX_DICTIONARY_BYTES),
        true,
        recovery,
      );
      if (result === undefined) throw new RecoverableXrefError();
      checkTrailer(result.dictionary);
      return { trailer: result.dictionary, entries, end: offset + start + result.end };
    }
    const section = /^(\d{1,10})[ \t]+(\d{1,10})[ \t]*$/.exec(current ?? '');
    if (section === null) break;
    const first = Number(section[1]);
    const count = Number(section[2]);
    spend(count);
    for (let i = 0; i < count; i++) {
      const row = /^(\d{10}) (\d{5}) ([nf]) ?$/.exec(nextLine() ?? '');
      const id = first + i;
      if (id >= MAX_PDF_ENTRIES) throw new Error('PDF reference limit');
      if (row === null || entries.has(id) || Number(row[2]) > 65535)
        throw new RecoverableXrefError();
      // Some tables number the standard object-zero sentinel as object one.
      if (recovery && id === 1 && row[1] === '0000000000' && row[2] === '65535' && row[3] === 'f')
        continue;
      entries.set(
        id,
        row[3] === 'f' || Number(row[1]) === 0
          ? null
          : { offset: Number(row[1]), generation: Number(row[2]) },
      );
    }
  }
  throw new RecoverableXrefError();
}

type PdfValue = string | PdfValue[] | Map<string, PdfValue>;

const dictionaryTokens = new RegExp(
  String.raw`%[^\r\n]*|[${PDF_SPACE}]+|<<|>>|\[|\]|\(|<[^<>]*>|\/[^[\]()<>/%${PDF_SPACE}]+|[^[\]()<>/%${PDF_SPACE}]+`,
  'y',
);

function pdfDictionary(source: string, prefix = false, recovery = false) {
  // Tokenize only bounded structural dictionaries. Strings, comments and names
  // remain distinct, so a nested or quoted /Pages cannot satisfy the catalog.
  dictionaryTokens.lastIndex = 0;
  const values: string[] = [];
  let nesting = 0;
  while (dictionaryTokens.lastIndex < source.length) {
    const token = dictionaryTokens.exec(source)?.[0];
    if (token === undefined) return undefined;
    if (token[0] === '%' || isPdfSpace(token.charCodeAt(0))) continue;
    if (values.length === 0 && token !== '<<') return undefined;
    if (token === '<<') nesting++;
    if (token === '>>') nesting--;
    if (token === '(') {
      let depth = 1;
      while (depth > 0 && dictionaryTokens.lastIndex < source.length) {
        const ch = source[dictionaryTokens.lastIndex++];
        if (ch === '\\') dictionaryTokens.lastIndex++;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (depth > 32) throw new Error('PDF string nesting limit');
      }
      if (depth !== 0) return undefined;
      values.push('string');
    } else {
      values.push(
        token.startsWith('/')
          ? token.replace(/#([0-9a-f]{2})/gi, (_, hex: string) =>
              String.fromCharCode(parseInt(hex, 16)),
            )
          : token,
      );
    }
    if (prefix && token === '>>' && nesting === 0) break;
  }
  let cursor = 0;
  function read(depth: number): PdfValue {
    const token = values[cursor++];
    if (token === undefined || depth > 32) throw new Error('Invalid PDF dictionary');
    if (token === '<<') {
      const dictionary = new Map<string, PdfValue>();
      while (values[cursor] !== '>>') {
        const key = values[cursor++];
        if (!key?.startsWith('/')) throw new Error('Invalid PDF key');
        if (!recovery && dictionary.has(key)) throw new RecoverableXrefError();
        dictionary.set(key, read(depth + 1));
      }
      cursor++;
      return dictionary;
    }
    if (token === '[') {
      const array: PdfValue[] = [];
      while (values[cursor] !== ']') array.push(read(depth + 1));
      cursor++;
      return array;
    }
    const generation = values[cursor];
    if (
      /^\+?\d{1,10}$/.test(token) &&
      generation !== undefined &&
      /^\d{1,5}$/.test(generation) &&
      values[cursor + 1] === 'R'
    ) {
      cursor += 2;
      return Number(token) + ':' + Number(generation);
    }
    if (/^(?:\/[\s\S]+|<[^<>]*>|string|true|false|null|[+-]?(?:\d+\.?\d*|\.\d+))$/.test(token))
      return token;
    throw new Error('Invalid PDF value');
  }
  const result = read(0);
  return cursor === values.length && result instanceof Map
    ? { dictionary: result, end: dictionaryTokens.lastIndex }
    : undefined;
}

function isPdfSpace(byte: number): boolean {
  return byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;
}

function isPdfTokenBoundary(source: string, offset: number): boolean {
  const char = source[offset];
  return char === undefined || isPdfSpace(source.charCodeAt(offset)) || '()<>[]{}/%'.includes(char);
}

function endObjectAt(source: string, offset: number): boolean {
  return (
    source.startsWith('endobj', offset) && isPdfTokenBoundary(source, offset + 'endobj'.length)
  );
}

function skipPdfSpace(source: string, offset: number): number {
  while (offset < source.length) {
    const byte = source.charCodeAt(offset);
    if (byte === 37) {
      while (offset < source.length && source[offset] !== '\r' && source[offset] !== '\n') offset++;
    } else if (isPdfSpace(byte)) offset++;
    else break;
  }
  return offset;
}

function pdfObjectDictionary(body: Buffer, end: number, offset: number) {
  const header = pdfObjectHeader(body, offset);
  if (header === undefined) return undefined;
  const source = body.toString(
    'latin1',
    header.end,
    Math.min(end, header.end + MAX_DICTIONARY_BYTES),
  );
  const result = pdfDictionary(source, true);
  return result === undefined ? undefined : { ...result, source };
}

function readPdfObject(body: Buffer, end: number, offset: number) {
  const result = pdfObjectDictionary(body, end, offset);
  return result !== undefined && endObjectAt(result.source, skipPdfSpace(result.source, result.end))
    ? result.dictionary
    : undefined;
}

function objectStreamDictionary(
  stream: ReturnType<typeof readObjectStream>,
  index: number,
  recovery = false,
) {
  const start = stream.objects[index]?.start;
  if (start === undefined) return undefined;
  const stop = stream.objects[index + 1]?.start ?? stream.source.length;
  return stop - start <= MAX_DICTIONARY_BYTES
    ? pdfDictionary(stream.source.slice(start, stop), false, recovery)?.dictionary
    : undefined;
}

function checkTrailer(
  trailer: Map<string, PdfValue> | undefined,
): asserts trailer is Map<string, PdfValue> {
  const size = pdfInteger(trailer?.get('/Size'));
  if (size !== undefined && size > MAX_PDF_ENTRIES) throw new Error('PDF reference limit');
  if (trailer === undefined || size === undefined || size < 1) throw new RecoverableXrefError();
}

function optionalPdfInteger(dictionary: Map<string, PdfValue>, key: string): number | undefined {
  if (!dictionary.has(key)) return undefined;
  const value = pdfInteger(dictionary.get(key));
  if (value === undefined) throw new Error('Invalid PDF offset');
  return value;
}

function pdfInteger(value: PdfValue | undefined): number | undefined {
  return typeof value === 'string' && /^\+?\d{1,10}$/.test(value) ? Number(value) : undefined;
}

function isPdfReference(value: PdfValue | undefined): value is string {
  return typeof value === 'string' && /^\d{1,10}:\d{1,5}$/.test(value);
}

function hasPdfPages(
  root: string,
  lookup: (ref: string) => Map<string, PdfValue> | undefined,
): boolean {
  const catalog = lookup(root);
  const pages = catalog?.get('/Pages');
  if (catalog?.get('/Type') !== '/Catalog' || !isPdfReference(pages)) return false;
  const visited = new Set([root]);
  function walk(ref: string, parent: string | null, depth: number): number {
    if (depth > 32 || visited.size >= 4096 || visited.has(ref))
      throw new Error('Invalid PDF page tree');
    visited.add(ref);
    const dictionary = lookup(ref);
    if (parent !== null && dictionary?.get('/Type') === '/Page') return 1;
    const kids = dictionary?.get('/Kids');
    if (dictionary?.get('/Type') !== '/Pages' || !Array.isArray(kids))
      throw new Error('Invalid PDF page node');
    let count = 0;
    for (const child of kids) {
      if (!isPdfReference(child)) throw new Error('Invalid PDF page reference');
      count += walk(child, ref, depth + 1);
    }
    return count;
  }
  return walk(pages, null, 0) > 0;
}

function readPdfStream(
  body: Buffer,
  offset: number,
  end: number,
  limit: number,
  resolveLength: (ref: string) => number | undefined,
) {
  const header = pdfObjectHeader(body, offset);
  if (header === undefined) throw new Error('Invalid PDF stream object');
  const source = body.toString(
    'latin1',
    header.end,
    Math.min(end, header.end + MAX_DICTIONARY_BYTES),
  );
  const result = pdfDictionary(source, true);
  if (result === undefined) throw new Error('Missing PDF stream dictionary');
  const dictionary = result.dictionary;
  const markerStart = skipPdfSpace(source, result.end);
  const marker = /^stream(?:\r\n|\n)/.exec(source.slice(markerStart));
  if (marker === null) throw new Error('Missing PDF stream marker');
  const length = dictionary.get('/Length');
  const size = isPdfReference(length) ? resolveLength(length) : pdfInteger(length);
  const start = header.end + markerStart + marker[0].length;
  if (
    size === undefined ||
    start + size >= end ||
    !/^(?:\r\n?|\n)?endstream\s+endobj\b/.test(
      body.toString('latin1', start + size, Math.min(end, start + size + 40)),
    )
  )
    throw new Error('Invalid PDF stream bounds');
  return decodePdfStream(body.subarray(start, start + size), dictionary, limit);
}

function decodePdfStream(encoded: Buffer, dictionary: Map<string, PdfValue>, limit: number) {
  const filter = dictionary.get('/Filter');
  const params = dictionary.get('/DecodeParms');
  const filters = Array.isArray(filter) ? filter : filter === undefined ? [] : [filter];
  const parameters = Array.isArray(params) ? params : params === undefined ? [] : [params];
  if (filters.length > 4 || (parameters.length !== 0 && parameters.length !== filters.length))
    throw new Error('Invalid PDF filter chain');
  if (limit < 1) throw new Error('PDF expansion limit');
  let bytes: Buffer = encoded;
  let budget = limit;
  for (const [index, name] of filters.entries()) {
    const options = parameters[index];
    if (options !== undefined && options !== 'null' && !(options instanceof Map))
      throw new Error('Invalid PDF filter parameters');
    const dictionary = options instanceof Map ? options : undefined;
    if (budget < 1) throw new Error('PDF expansion limit');
    switch (name) {
      case '/FlateDecode':
        bytes = inflateSync(bytes, { maxOutputLength: budget });
        budget -= bytes.length;
        if (dictionary?.has('/Predictor')) bytes = decodePredictor(bytes, dictionary);
        else budget += bytes.length;
        break;
      case '/LZWDecode':
        bytes = decodeLzw(bytes, budget, dictionary);
        budget -= bytes.length;
        if (dictionary?.has('/Predictor')) bytes = decodePredictor(bytes, dictionary);
        else budget += bytes.length;
        break;
      case '/ASCIIHexDecode':
        bytes = decodeAsciiHex(bytes, budget);
        break;
      case '/ASCII85Decode':
        bytes = decodeAscii85(bytes, budget);
        break;
      case '/RunLengthDecode':
        bytes = decodeRunLength(bytes, budget);
        break;
      default:
        throw new Error('Unsupported PDF structural filter');
    }
    budget -= bytes.length;
  }
  if (filters.length === 0) budget -= bytes.length;
  if (budget < 0) throw new Error('PDF expansion limit');
  return { dictionary, bytes, work: limit - budget };
}

function decodeAsciiHex(input: Buffer, limit: number): Buffer {
  const output = Buffer.allocUnsafe(Math.min(limit, Math.ceil(input.length / 2)));
  let total = 0;
  let high: number | undefined;
  for (let index = 0; index < input.length; index++) {
    const byte = input.readUInt8(index);
    if (isPdfSpace(byte)) continue;
    if (byte === 62 && input.subarray(index + 1).every(isPdfSpace)) {
      if (high !== undefined) {
        if (total >= output.length) break;
        output[total++] = high << 4;
      }
      return output.subarray(0, total);
    }
    const lower = byte | 32;
    const digit =
      byte >= 48 && byte <= 57 ? byte - 48 : lower >= 97 && lower <= 102 ? lower - 87 : -1;
    if (digit < 0) break;
    if (high === undefined) high = digit;
    else {
      if (total >= output.length) break;
      output[total++] = (high << 4) | digit;
      high = undefined;
    }
  }
  throw new Error('Invalid PDF hex stream');
}

function decodeAscii85(input: Buffer, limit: number): Buffer {
  const output = Buffer.allocUnsafe(Math.min(limit, input.length * 4));
  let total = 0;
  let value = 0;
  let digits = 0;
  function emit(number: number, count: number) {
    if (number > 0xffffffff || total + count > output.length)
      throw new Error('Invalid PDF ASCII85 group');
    for (let i = 0; i < count; i++) output[total++] = (number >>> (24 - 8 * i)) & 255;
  }
  for (let index = 0; index < input.length; index++) {
    const byte = input.readUInt8(index);
    if (isPdfSpace(byte)) continue;
    if (byte === 122 && digits === 0) {
      emit(0, 4);
    } else if (byte >= 33 && byte <= 117) {
      value = value * 85 + byte - 33;
      if (++digits === 5) {
        emit(value, 4);
        digits = 0;
        value = 0;
      }
    } else if (byte === 126 && input[index + 1] === 62 && digits !== 1) {
      if (!input.subarray(index + 2).every(isPdfSpace))
        throw new Error('Invalid PDF ASCII85 terminator');
      if (digits > 0) {
        for (let i = digits; i < 5; i++) value = value * 85 + 84;
        emit(value, digits - 1);
      }
      return output.subarray(0, total);
    } else break;
  }
  throw new Error('Invalid PDF ASCII85 stream');
}

function decodeRunLength(input: Buffer, limit: number): Buffer {
  const output = Buffer.allocUnsafe(Math.min(limit, input.length * 64));
  let total = 0;
  let cursor = 0;
  while (cursor < input.length) {
    const code = input.readUInt8(cursor++);
    if (code === 128 && cursor === input.length) return output.subarray(0, total);
    const literal = code < 128;
    const length = literal ? code + 1 : 257 - code;
    if (
      code === 128 ||
      total + length > output.length ||
      cursor + (literal ? length : 1) > input.length
    )
      break;
    if (literal) input.copy(output, total, cursor, cursor + length);
    else output.fill(input.readUInt8(cursor), total, total + length);
    cursor += literal ? length : 1;
    total += length;
  }
  throw new Error('Invalid PDF run-length stream');
}

function decodeLzw(
  input: Buffer,
  limit: number,
  options: Map<string, PdfValue> | undefined,
): Buffer {
  const early = options === undefined ? 1 : (optionalPdfInteger(options, '/EarlyChange') ?? 1);
  if (early !== 0 && early !== 1) throw new Error('Invalid PDF LZW parameters');
  const output = Buffer.allocUnsafe(limit);
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const reversed = new Uint8Array(4096);
  let total = 0;
  let bit = 0;
  let width = 9;
  let next = 258;
  let previous = -1;
  let first = 0;
  while (bit + width <= input.length * 8) {
    let code = 0;
    for (let i = 0; i < width; i++, bit++)
      code = (code << 1) | ((input.readUInt8(bit >> 3) >> (7 - (bit & 7))) & 1);
    if (code === 257) return output.subarray(0, total);
    if (code === 256) {
      width = 9;
      next = 258;
      previous = -1;
      continue;
    }
    let current = code;
    let length = 0;
    if (code === next && previous >= 0 && next < 4096) {
      reversed[length++] = first;
      current = previous;
    } else if (code >= next) break;
    while (current >= 258) {
      reversed[length++] = suffix[current] ?? 0;
      current = prefix[current] ?? 0;
    }
    first = current;
    reversed[length++] = first;
    if (total + length > limit) break;
    while (length > 0) output[total++] = reversed[--length] ?? 0;
    if (previous >= 0 && next < 4096) {
      prefix[next] = previous;
      suffix[next++] = first;
      if (width < 12 && next + early === 2 ** width) width++;
    }
    previous = code;
  }
  throw new Error('Invalid PDF LZW stream');
}

function pdfIntegers(value: PdfValue | undefined): number[] {
  if (!Array.isArray(value)) throw new RecoverableXrefError();
  return value.map((item) => {
    const number = pdfInteger(item);
    if (number === undefined) throw new RecoverableXrefError();
    return number;
  });
}

function decodePredictor(bytes: Buffer, params: Map<string, PdfValue> | undefined): Buffer {
  if (params === undefined) return bytes;
  const predictor = optionalPdfInteger(params, '/Predictor') ?? 1;
  if (predictor === 1) return bytes;
  const columns = optionalPdfInteger(params, '/Columns') ?? 1;
  const colors = optionalPdfInteger(params, '/Colors') ?? 1;
  const bits = optionalPdfInteger(params, '/BitsPerComponent') ?? 8;
  if (
    columns < 1 ||
    columns > 65536 ||
    colors < 1 ||
    colors > 32 ||
    ![1, 2, 4, 8, 16].includes(bits)
  )
    throw new Error('Invalid PDF predictor dimensions');
  const width = Math.ceil((columns * colors * bits) / 8);
  if (predictor === 2) {
    if (bytes.length % width !== 0 || (bytes.length * 8) / bits > 16 * 1024 * 1024)
      throw new Error('Invalid PDF TIFF predictor length');
    const result = Buffer.from(bytes);
    const mask = (1 << bits) - 1;
    const get = (bit: number) =>
      bits === 16
        ? result.readUInt16BE(bit / 8)
        : (result.readUInt8(bit >> 3) >> (8 - bits - (bit & 7))) & mask;
    for (let row = 0; row < bytes.length; row += width) {
      for (let sample = colors; sample < columns * colors; sample++) {
        const bit = row * 8 + sample * bits;
        const value = (get(bit) + get(bit - colors * bits)) & mask;
        if (bits === 16) result.writeUInt16BE(value, bit / 8);
        else {
          const shift = 8 - bits - (bit & 7);
          const offset = bit >> 3;
          result[offset] = (result.readUInt8(offset) & ~(mask << shift)) | (value << shift);
        }
      }
    }
    return result;
  }
  if (predictor < 10 || predictor > 15 || bytes.length % (width + 1) !== 0)
    throw new Error('Invalid PDF PNG predictor');
  const rows = bytes.length / (width + 1);
  const pixel = Math.ceil((colors * bits) / 8);
  const result = Buffer.alloc(rows * width);
  for (let row = 0; row < rows; row++) {
    const filter = bytes.readUInt8(row * (width + 1));
    for (let col = 0; col < width; col++) {
      const index = row * width + col;
      const left = col >= pixel ? result.readUInt8(index - pixel) : 0;
      const up = row > 0 ? result.readUInt8(index - width) : 0;
      const aboveLeft = col >= pixel && row > 0 ? result.readUInt8(index - width - pixel) : 0;
      let delta: number;
      switch (filter) {
        case 0:
          delta = 0;
          break;
        case 1:
          delta = left;
          break;
        case 2:
          delta = up;
          break;
        case 3:
          delta = (left + up) >> 1;
          break;
        case 4: {
          const estimate = left + up - aboveLeft;
          const a = Math.abs(estimate - left);
          const b = Math.abs(estimate - up);
          const c = Math.abs(estimate - aboveLeft);
          delta = a <= b && a <= c ? left : b <= c ? up : aboveLeft;
          break;
        }
        default:
          throw new Error('Invalid PDF predictor row');
      }
      result.writeUInt8((bytes.readUInt8(row * (width + 1) + 1 + col) + delta) & 255, index);
    }
  }
  return result;
}

function readStreamXref(
  { dictionary, bytes }: ReturnType<typeof readPdfStream>,
  spend: (count: number) => void,
): XrefSection {
  checkTrailer(dictionary);
  if (dictionary.get('/Type') !== '/XRef') throw new Error('Wrong PDF stream type');
  rejectEncrypted(dictionary);
  const widths = pdfIntegers(dictionary.get('/W'));
  const rowWidth = widths.reduce((sum, width) => sum + width, 0);
  if (widths.length !== 3 || widths.some((width) => width > 6) || rowWidth === 0)
    throw new RecoverableXrefError();
  const size = pdfInteger(dictionary.get('/Size')) ?? 0;
  const index = dictionary.has('/Index') ? pdfIntegers(dictionary.get('/Index')) : [0, size];
  if (index.length % 2 !== 0) throw new RecoverableXrefError();
  const entries = new Map<number, PdfEntry>();
  let cursor = 0;
  for (let section = 0; section < index.length; section += 2) {
    const first = index[section];
    const count = index[section + 1];
    if (
      first === undefined ||
      count === undefined ||
      first + count > size ||
      cursor + count * rowWidth > bytes.length
    )
      throw new RecoverableXrefError();
    spend(count);
    for (let id = first; id < first + count; id++) {
      if (entries.has(id)) throw new RecoverableXrefError();
      const [type = 1, value = 0, extra = 0] = widths.map((width, field) => {
        const result = width === 0 ? (field === 0 ? 1 : 0) : bytes.readUIntBE(cursor, width);
        cursor += width;
        return result;
      });
      if (type === 0 || (type === 1 && value === 0)) entries.set(id, null);
      else if (type === 1 && extra <= 65535) entries.set(id, { offset: value, generation: extra });
      else if (type === 2 && value > 0 && value < size && extra < 4096)
        entries.set(id, { stream: value, index: extra });
      else throw new RecoverableXrefError();
    }
  }
  if (cursor !== bytes.length) throw new RecoverableXrefError();
  return { trailer: dictionary, entries };
}

function readObjectStream({ dictionary, bytes }: ReturnType<typeof readPdfStream>) {
  const count = pdfInteger(dictionary.get('/N'));
  const first = pdfInteger(dictionary.get('/First'));
  if (
    dictionary.get('/Type') !== '/ObjStm' ||
    count === undefined ||
    count < 1 ||
    count > 4096 ||
    first === undefined ||
    first > bytes.length ||
    first > 64 * 1024
  )
    throw new Error('Invalid PDF object stream');
  const header = bytes
    .toString('latin1', 0, first)
    .replace(/%[^\r\n]*/g, '')
    .trim()
    .split(/\s+/);
  if (header.length !== count * 2) throw new Error('Invalid PDF object stream index');
  const objects: { id: number; start: number }[] = [];
  const ids = new Set<number>();
  let previousStart = -1;
  for (let i = 0; i < header.length; i += 2) {
    const id = pdfInteger(header[i]);
    const start = pdfInteger(header[i + 1]);
    if (
      id === undefined ||
      id === 0 ||
      ids.has(id) ||
      start === undefined ||
      start <= previousStart ||
      first + start >= bytes.length
    )
      throw new Error('Invalid PDF object stream entry');
    ids.add(id);
    previousStart = start;
    objects.push({ id, start });
  }
  return { source: bytes.toString('latin1', first), objects };
}
