import { inflateSync } from 'node:zlib';

export class EncryptedPdfError extends Error {}

const MAX_PDF_ENTRIES = 100_000;
const MAX_PDF_SECTIONS = 32;
const MAX_PDF_PADDING = 1024;
const MAX_DICTIONARY_BYTES = 64 * 1024;
const PDF_NUL = String.fromCharCode(0);

type PdfEntry = { generation: number; offset: number } | { stream: number; index: number } | null;
type XrefSection = { trailer: Map<string, PdfValue>; entries: Map<number, PdfEntry> };

export function isPdf(body: Buffer): boolean {
  const header = /%PDF-(?:1\.[0-7]|2\.0)(?:\r\n?|\n)/.exec(
    body.toString('latin1', 0, MAX_PDF_PADDING + 16),
  );
  if (header === null || header.index > MAX_PDF_PADDING) return false;
  const start = header.index + header[0].length;
  const tailStart = Math.max(0, body.length - MAX_PDF_PADDING - 64);
  const tail = body.toString('latin1', tailStart).replaceAll(PDF_NUL, ' ');
  const marker = /[\r\n]startxref[ \t]*[\r\n]+([0-9]{1,10})[ \t]*[\r\n]+%%EOF(?=[\t\n\f\r ]|$)/g;
  let last: RegExpExecArray | undefined;
  for (const match of tail.matchAll(marker)) last = match;
  if (last === undefined || tail.length - last.index - last[0].length > MAX_PDF_PADDING)
    return false;
  const end = tailStart + last.index;
  const first = Number(last[1]);
  const bias = isXrefAt(body, first) ? 0 : header.index;
  const entries = new Map<number, PdfEntry>();
  const seen = new Set<number>();
  let remaining = 8 * 1024 * 1024;
  let entryBudget = MAX_PDF_ENTRIES;
  const spendEntries = (count: number) => {
    entryBudget -= count;
    if (count < 1 || entryBudget < 0) throw new Error('PDF reference limit');
  };
  const resolveLength = (ref: string): number | undefined => {
    const [id = -1, generation] = ref.split(':').map(Number);
    const entry = entries.get(id);
    if (!entry || !('offset' in entry) || entry.generation !== generation) return undefined;
    const offset = entry.offset + bias;
    const object = /^\d+\s+\d+\s+obj\s+(\d{1,10})\s+endobj\b/.exec(
      body.toString('latin1', offset, Math.min(end, offset + 128)),
    );
    return pdfInteger(object?.[1]);
  };
  const unpack = (offset: number) => {
    const stream = readPdfStream(body, offset, end, remaining, resolveLength);
    remaining -= stream.work;
    return stream;
  };
  const visit = (pointer: number): number => {
    const offset = pointer + bias;
    if (offset < start || offset >= end || seen.size >= MAX_PDF_SECTIONS || seen.has(offset))
      throw new Error('Invalid PDF cross-reference chain');
    seen.add(offset);
    return offset;
  };
  let pointer: number | undefined = first;
  let root: PdfValue | undefined;
  while (pointer !== undefined) {
    const offset = visit(pointer);
    const classic = body.toString('latin1', offset, offset + 4) === 'xref';
    const section = classic
      ? readClassicXref(body, offset, end, spendEntries)
      : readStreamXref(unpack(offset), spendEntries);
    const { trailer } = section;
    const hybrid = optionalPdfInteger(trailer, '/XRefStm');
    if (hybrid !== undefined) {
      if (!classic) throw new Error('Nested supplemental PDF cross-reference');
      const supplemental = readStreamXref(unpack(visit(hybrid)), spendEntries);
      // Entries in the supplemental stream supersede the table's compatibility entries.
      for (const [id, entry] of supplemental.entries) section.entries.set(id, entry);
    }
    if (trailer.has('/Encrypt') && trailer.get('/Encrypt') !== 'null')
      throw new EncryptedPdfError();
    root ??= trailer.get('/Root');
    for (const [id, entry] of section.entries) {
      if (entry !== null && 'offset' in entry) {
        const position = entry.offset + bias;
        if (
          position < start ||
          position >= end ||
          pdfObjectHeader(body, position)?.ref !== id + ':' + entry.generation
        )
          throw new Error('Invalid PDF cross-reference object');
      }
      // Free entries also mask older objects, regardless of their generation.
      if (!entries.has(id)) entries.set(id, entry);
    }
    pointer = optionalPdfInteger(trailer, '/Prev');
  }
  if (!isPdfReference(root)) return false;

  const objectStreams = new Map<number, ReturnType<typeof readObjectStream>>();
  return hasPdfPages(root, (ref) => {
    const [id, generation] = ref.split(':').map(Number);
    if (id === undefined) return undefined;
    const entry = entries.get(id);
    if (!entry) return undefined;
    if ('offset' in entry)
      return generation === entry.generation
        ? readPdfObject(body, end, entry.offset + bias)
        : undefined;
    if (generation !== 0) return undefined;
    let stream = objectStreams.get(entry.stream);
    if (stream === undefined) {
      const location = entries.get(entry.stream);
      if (!location || !('offset' in location) || location.generation !== 0) return undefined;
      stream = readObjectStream(unpack(location.offset + bias));
      objectStreams.set(entry.stream, stream);
    }
    const object = stream.objects[entry.index];
    if (object?.id !== id) return undefined;
    const stop = stream.objects[entry.index + 1]?.start ?? stream.source.length;
    return stop - object.start <= MAX_DICTIONARY_BYTES
      ? pdfDictionary(stream.source.slice(object.start, stop))?.dictionary
      : undefined;
  });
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
): XrefSection {
  const source = body.toString(
    'latin1',
    offset,
    Math.min(end, offset + MAX_PDF_ENTRIES * 24 + MAX_DICTIONARY_BYTES),
  );
  const line = /([^\r\n]*)(?:\r\n?|\n|$)/y;
  const nextLine = () => line.exec(source)?.[1];
  if (nextLine()?.trimEnd() !== 'xref') throw new Error('Invalid PDF table');
  const entries = new Map<number, PdfEntry>();
  while (line.lastIndex < source.length) {
    const lineStart = line.lastIndex;
    const current = nextLine();
    const trailerStart = /^trailer(?:[ \t]+|$)/.exec(current ?? '');
    if (trailerStart !== null) {
      const start = lineStart + trailerStart[0].length;
      const trailer = pdfDictionary(
        source.slice(start, start + MAX_DICTIONARY_BYTES),
        true,
      )?.dictionary;
      checkTrailer(trailer);
      return { trailer, entries };
    }
    const section = /^(\d{1,10})[ \t]+(\d{1,10})[ \t]*$/.exec(current ?? '');
    if (section === null) break;
    const first = Number(section[1]);
    const count = Number(section[2]);
    spend(count);
    for (let i = 0; i < count; i++) {
      const row = /^(\d{10}) (\d{5}) ([nf]) ?$/.exec(nextLine() ?? '');
      const id = first + i;
      if (row === null || id >= MAX_PDF_ENTRIES || entries.has(id) || Number(row[2]) > 65535)
        throw new Error('Invalid PDF cross-reference row');
      entries.set(
        id,
        row[3] === 'f' ? null : { offset: Number(row[1]), generation: Number(row[2]) },
      );
    }
  }
  throw new Error('Missing PDF trailer');
}

type PdfValue = string | PdfValue[] | Map<string, PdfValue>;

function pdfDictionary(source: string, prefix = false) {
  // Tokenize only bounded structural dictionaries. Strings, comments and names
  // remain distinct, so a nested or quoted /Pages cannot satisfy the catalog.
  source = source.replaceAll(PDF_NUL, ' ');
  const tokens =
    /%[^\r\n]*|[\t\n\f\r ]+|<<|>>|\[|\]|\(|<[^<>]*>|\/[^[\]()<>/%\t\n\f\r ]+|[^[\]()<>/%\t\n\f\r ]+/y;
  const values: string[] = [];
  let nesting = 0;
  while (tokens.lastIndex < source.length) {
    const token = tokens.exec(source)?.[0];
    if (token === undefined) return undefined;
    if (/^[%\t\n\f\r ]/.test(token)) continue;
    if (token === '<<') nesting++;
    if (token === '>>') nesting--;
    if (token === '(') {
      let depth = 1;
      while (depth > 0 && tokens.lastIndex < source.length) {
        const ch = source[tokens.lastIndex++];
        if (ch === '\\') tokens.lastIndex++;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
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
        if (!key?.startsWith('/') || dictionary.has(key)) throw new Error('Invalid PDF key');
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
    ? { dictionary: result, end: tokens.lastIndex }
    : undefined;
}

function isPdfSpace(byte: number): boolean {
  return byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;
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

function readPdfObject(body: Buffer, end: number, offset: number) {
  const header = pdfObjectHeader(body, offset);
  if (header === undefined) return undefined;
  const source = body.toString(
    'latin1',
    header.end,
    Math.min(end, header.end + MAX_DICTIONARY_BYTES),
  );
  const result = pdfDictionary(source, true);
  if (
    result === undefined ||
    !/^endobj(?:[\t\n\f\r %]|$)/.test(source.slice(skipPdfSpace(source, result.end)))
  )
    return undefined;
  return result.dictionary;
}

function checkTrailer(
  trailer: Map<string, PdfValue> | undefined,
): asserts trailer is Map<string, PdfValue> {
  const size = pdfInteger(trailer?.get('/Size'));
  if (trailer === undefined || size === undefined || size < 1 || size > MAX_PDF_ENTRIES)
    throw new Error('Invalid PDF trailer size');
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
    if (parent !== null && dictionary?.get('/Parent') !== parent)
      throw new Error('Invalid PDF page parent');
    if (parent !== null && dictionary?.get('/Type') === '/Page') return 1;
    const kids = dictionary?.get('/Kids');
    if (dictionary?.get('/Type') !== '/Pages' || !Array.isArray(kids))
      throw new Error('Invalid PDF page node');
    let count = 0;
    for (const child of kids) {
      if (!isPdfReference(child)) throw new Error('Invalid PDF page reference');
      count += walk(child, ref, depth + 1);
    }
    if (count !== pdfInteger(dictionary.get('/Count'))) throw new Error('Invalid PDF page count');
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
  const size =
    isPdfReference(length) && dictionary.get('/Type') === '/ObjStm'
      ? resolveLength(length)
      : pdfInteger(length);
  const start = header.end + markerStart + marker[0].length;
  if (
    size === undefined ||
    start + size >= end ||
    !/^(?:\r\n?|\n)?endstream\s+endobj\b/.test(
      body.toString('latin1', start + size, Math.min(end, start + size + 40)),
    )
  )
    throw new Error('Invalid PDF stream bounds');
  const encoded = body.subarray(start, start + size);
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
      case '/ASCIIHexDecode': {
        const hex = bytes
          .toString('latin1')
          .replaceAll(PDF_NUL, '')
          .replace(/[\t\n\f\r ]/g, '');
        if (!/^[a-f0-9]*>$/i.test(hex) || Math.ceil((hex.length - 1) / 2) > budget)
          throw new Error('Invalid PDF hex stream');
        const digits = hex.slice(0, -1);
        bytes = Buffer.from(digits.length % 2 === 1 ? digits + '0' : digits, 'hex');
        break;
      }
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
      if (!/^[\t\n\f\r ]*$/.test(input.toString('latin1', index + 2).replaceAll(PDF_NUL, '')))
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
  if (!Array.isArray(value)) throw new Error('Expected PDF integer array');
  return value.map((item) => {
    const number = pdfInteger(item);
    if (number === undefined) throw new Error('Expected PDF integer');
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
  if (dictionary.has('/Encrypt') && dictionary.get('/Encrypt') !== 'null')
    throw new EncryptedPdfError();
  const widths = pdfIntegers(dictionary.get('/W'));
  const rowWidth = widths.reduce((sum, width) => sum + width, 0);
  if (widths.length !== 3 || widths.some((width) => width > 6) || rowWidth === 0)
    throw new Error('Invalid PDF cross-reference widths');
  const size = pdfInteger(dictionary.get('/Size')) ?? 0;
  const index = dictionary.has('/Index') ? pdfIntegers(dictionary.get('/Index')) : [0, size];
  if (index.length % 2 !== 0) throw new Error('Invalid PDF cross-reference index');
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
      throw new Error('Invalid PDF cross-reference section');
    spend(count);
    for (let id = first; id < first + count; id++) {
      if (entries.has(id)) throw new Error('Overlapping PDF cross-reference sections');
      const [type = 1, value = 0, extra = 0] = widths.map((width, field) => {
        const result = width === 0 ? (field === 0 ? 1 : 0) : bytes.readUIntBE(cursor, width);
        cursor += width;
        return result;
      });
      if (type === 0) entries.set(id, null);
      else if (type === 1 && extra <= 65535) entries.set(id, { offset: value, generation: extra });
      else if (type === 2 && value > 0 && value < size && extra < 4096)
        entries.set(id, { stream: value, index: extra });
      else throw new Error('Invalid PDF cross-reference entry');
    }
  }
  if (cursor !== bytes.length) throw new Error('Invalid PDF cross-reference length');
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
