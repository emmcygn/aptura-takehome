import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync, inflateSync } from 'node:zlib';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { UPLOAD_LIMITS } from '@aptura/ports';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function checkUploadBytes(bytes: Uint8Array, contentType: string, size: number): boolean {
  if (size !== bytes.byteLength || size < 1 || size > UPLOAD_LIMITS['staging/cv/'].maxBytes)
    return false;
  const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    switch (contentType) {
      case 'application/pdf':
        return isPdf(body);
      case DOCX:
        return isDocx(body);
      case 'text/plain': {
        const value = utf8.decode(body);
        return (
          value.trim().length > 0 &&
          !value.trimStart().startsWith('%PDF-') &&
          !hasTextControls(value)
        );
      }
      default:
        return false;
    }
  } catch {
    // Bounds checks, decoding, and decompression can reject malformed input.
    return false;
  }
}

function hasTextControls(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
    if (code >= 127 && code <= 159) return true;
  }
  return false;
}

function isPdf(body: Buffer): boolean {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)(?:\r\n?|\n)/.test(body.toString('latin1', 0, 16))) return false;
  const tail = body.toString('latin1', Math.max(0, body.length - 1024));
  const end = /(?:\r\n?|\n)startxref[ \t]*[\r\n]+([0-9]{1,10})[ \t]*[\r\n]+%%EOF[ \t\r\n]*$/.exec(
    tail,
  );
  if (end?.[1] === undefined) return false;
  const offset = Number(end[1]);
  const endOffset = body.length - tail.length + end.index;
  if (offset < 9 || offset >= endOffset) return false;

  const crossReference = body.toString('latin1', offset, endOffset);
  if (!crossReference.startsWith('xref')) return hasCompressedPdfPages(body, offset, endOffset);

  const line = /([^\r\n]*)(?:\r\n?|\n|$)/y;
  const nextLine = () => line.exec(crossReference)?.[1];
  if (nextLine()?.trimEnd() !== 'xref') return false;
  const objects = new Map<string, number>();
  let entries = 0;
  while (line.lastIndex < crossReference.length) {
    const current = nextLine();
    if (current?.trim() === 'trailer') {
      const trailer = crossReference.slice(line.lastIndex);
      if (trailer.length > 8192) return false;
      const root = pdfRoot(pdfDictionary(trailer));
      return (
        root !== undefined &&
        hasPdfPages(root, (ref) => readPdfObject(body, offset, objects.get(ref)))
      );
    }
    const section = /^(\d{1,10})[ \t]+(\d{1,5})[ \t]*$/.exec(current ?? '');
    if (section === null) return false;
    const first = Number(section[1]);
    const count = Number(section[2]);
    entries += count;
    if (count <= 0 || entries > 100_000) return false;
    for (let j = 0; j < count; j++) {
      const entry = /^(\d{10}) (\d{5}) ([nf]) ?$/.exec(nextLine() ?? '');
      if (entry === null) return false;
      if (entry[3] === 'f') continue;
      const objectOffset = Number(entry[1]);
      if (objectOffset < 9 || objectOffset >= offset) return false;
      const object = /^(\d{1,10})[ \t]+(\d{1,5})[ \t]+obj\b/.exec(
        body.toString('latin1', objectOffset, objectOffset + 32),
      );
      if (
        object === null ||
        Number(object[1]) !== first + j ||
        Number(object[2]) !== Number(entry[2])
      )
        return false;
      const identity = first + j + ':' + Number(entry[2]);
      if (objects.has(identity)) return false;
      objects.set(identity, objectOffset);
    }
  }
  return false;
}

type PdfValue = string | PdfValue[] | Map<string, PdfValue>;

function pdfDictionary(source: string): Map<string, PdfValue> | undefined {
  // Tokenize only bounded structural dictionaries. Strings, comments and names
  // remain distinct, so a nested or quoted /Pages cannot satisfy the catalog.
  source = source.replaceAll(String.fromCharCode(0), ' ');
  const tokens =
    /%[^\r\n]*|[\t\n\f\r ]+|<<|>>|\[|\]|\(|<[^<>]*>|\/[^[\]()<>/%\t\n\f\r ]+|[^[\]()<>/%\t\n\f\r ]+/y;
  const values: string[] = [];
  while (tokens.lastIndex < source.length) {
    const token = tokens.exec(source)?.[0];
    if (token === undefined) return undefined;
    if (/^[%\t\n\f\r ]/.test(token)) continue;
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
      /^\d{1,10}$/.test(token) &&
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
  return cursor === values.length && result instanceof Map ? result : undefined;
}

function readPdfObject(body: Buffer, end: number, offset: number | undefined) {
  if (offset === undefined) return undefined;
  const object = /^\d+\s+\d+\s+obj\s*([\s\S]*?)\bendobj\b/.exec(
    body.toString('latin1', offset, Math.min(end, offset + 8192)),
  );
  return object?.[1] === undefined ? undefined : pdfDictionary(object[1]);
}

function pdfRoot(dictionary: Map<string, PdfValue> | undefined): string | undefined {
  const root = dictionary?.get('/Root');
  const size = pdfInteger(dictionary?.get('/Size'));
  return dictionary !== undefined &&
    isPdfReference(root) &&
    size !== undefined &&
    size > 0 &&
    size <= 100_000 &&
    !dictionary.has('/Encrypt') &&
    !dictionary.has('/Prev') &&
    !dictionary.has('/XRefStm')
    ? root
    : undefined;
}

function pdfInteger(value: PdfValue | undefined): number | undefined {
  return typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : undefined;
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
    if (String(count) !== dictionary.get('/Count')) throw new Error('Invalid PDF page count');
    return count;
  }
  return walk(pages, null, 0) > 0;
}

function readPdfStream(body: Buffer, offset: number, end: number, limit: number) {
  const prefix = /^(\d{1,10})\s+(\d{1,5})\s+obj\s*(<<[\s\S]*?>>)\s*stream(?:\r\n|\n)/.exec(
    body.toString('latin1', offset, Math.min(end, offset + 8192)),
  );
  if (prefix?.[3] === undefined) throw new Error('Invalid PDF stream');
  const dictionary = pdfDictionary(prefix[3]);
  const size = pdfInteger(dictionary?.get('/Length'));
  const start = offset + prefix[0].length;
  if (
    dictionary === undefined ||
    size === undefined ||
    start + size >= end ||
    !/^(?:\r\n?|\n)?endstream\s+endobj\b/.test(
      body.toString('latin1', start + size, Math.min(end, start + size + 40)),
    )
  )
    throw new Error('Invalid PDF stream bounds');
  const encoded = body.subarray(start, start + size);
  const filter = dictionary.get('/Filter');
  let bytes: Buffer;
  if (filter === '/FlateDecode' && limit > 0)
    bytes = inflateSync(encoded, { maxOutputLength: limit });
  else if (filter === undefined && size <= limit) bytes = encoded;
  else throw new Error('Unsupported PDF stream filter or size');
  return { dictionary, bytes, ref: Number(prefix[1]) + ':' + Number(prefix[2]) };
}

function pdfIntegers(value: PdfValue | undefined): number[] {
  if (!Array.isArray(value)) throw new Error('Expected PDF integer array');
  return value.map((item) => {
    const number = pdfInteger(item);
    if (number === undefined) throw new Error('Expected PDF integer');
    return number;
  });
}

function decodeXrefRows(bytes: Buffer, width: number, rows: number, params: PdfValue | undefined) {
  if (
    params === undefined ||
    (params instanceof Map && pdfInteger(params.get('/Predictor')) === 1)
  ) {
    if (bytes.length !== rows * width) throw new Error('Invalid PDF cross-reference size');
    return bytes;
  }
  if (!(params instanceof Map)) throw new Error('Invalid PDF cross-reference parameters');
  const predictor = pdfInteger(params.get('/Predictor'));
  if (
    predictor === undefined ||
    predictor < 10 ||
    predictor > 15 ||
    pdfInteger(params.get('/Columns')) !== width ||
    (params.has('/Colors') && pdfInteger(params.get('/Colors')) !== 1) ||
    (params.has('/BitsPerComponent') && pdfInteger(params.get('/BitsPerComponent')) !== 8) ||
    bytes.length !== rows * (width + 1)
  )
    throw new Error('Unsupported PDF cross-reference predictor');
  const result = Buffer.alloc(rows * width);
  for (let row = 0; row < rows; row++) {
    const filter = bytes.readUInt8(row * (width + 1));
    for (let col = 0; col < width; col++) {
      const index = row * width + col;
      const left = col > 0 ? result.readUInt8(index - 1) : 0;
      const up = row > 0 ? result.readUInt8(index - width) : 0;
      const aboveLeft = col > 0 && row > 0 ? result.readUInt8(index - width - 1) : 0;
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

type PdfEntry = { offset: number } | { stream: string; index: number };

function hasCompressedPdfPages(body: Buffer, offset: number, end: number): boolean {
  let remaining = 8 * 1024 * 1024;
  const crossReference = readPdfStream(body, offset, end, remaining);
  remaining -= crossReference.bytes.length;
  const { dictionary } = crossReference;
  const root = pdfRoot(dictionary);
  if (root === undefined || dictionary.get('/Type') !== '/XRef') return false;
  const widths = pdfIntegers(dictionary.get('/W'));
  const rowWidth = widths.reduce((sum, width) => sum + width, 0);
  if (widths.length !== 3 || widths.some((width) => width > 6) || rowWidth === 0) return false;
  const size = pdfInteger(dictionary.get('/Size')) ?? 0;
  const index = dictionary.has('/Index') ? pdfIntegers(dictionary.get('/Index')) : [0, size];
  if (index.length % 2 !== 0) return false;
  const sections: { start: number; count: number }[] = [];
  let rows = 0;
  let previousEnd = 0;
  while (sections.length * 2 < index.length) {
    const start = index[sections.length * 2] ?? 0;
    const count = index[sections.length * 2 + 1] ?? 0;
    if (start < previousEnd || count === 0 || start + count > size) return false;
    previousEnd = start + count;
    rows += count;
    sections.push({ start, count });
  }
  const bytes = decodeXrefRows(
    crossReference.bytes,
    rowWidth,
    rows,
    dictionary.get('/DecodeParms'),
  );
  let position = 0;
  const entries = new Map<string, PdfEntry>();
  for (const { start, count } of sections) {
    for (let id = start; id < start + count; id++) {
      const [type, first, second] = widths.map((width, field) => {
        if (width === 0) return field === 0 ? 1 : 0;
        const value = bytes.readUIntBE(position, width);
        position += width;
        return value;
      });
      if (first === undefined || second === undefined) return false;
      if (type === 0) continue;
      if (type === 1 && first >= 9 && first <= offset && second <= 65535) {
        entries.set(id + ':' + second, { offset: first });
      } else if (type === 2 && first > 0 && first < size) {
        entries.set(id + ':0', { stream: first + ':0', index: second });
      } else return false;
    }
  }
  const objectStreams = new Map<
    string,
    { source: string; objects: { id: number; start: number }[] }
  >();
  return hasPdfPages(root, (ref) => {
    const entry = entries.get(ref);
    if (entry === undefined) return undefined;
    if ('offset' in entry) {
      const start = body.toString('latin1', entry.offset, entry.offset + 32);
      const header = /^(\d{1,10})\s+(\d{1,5})\s+obj\b/.exec(start);
      if (header === null || Number(header[1]) + ':' + Number(header[2]) !== ref) return undefined;
      return readPdfObject(body, offset, entry.offset);
    }
    let stream = objectStreams.get(entry.stream);
    if (stream === undefined) {
      const location = entries.get(entry.stream);
      if (location === undefined || !('offset' in location)) return undefined;
      const unpacked = readPdfStream(body, location.offset, offset, remaining);
      remaining -= unpacked.bytes.length;
      const { dictionary, bytes } = unpacked;
      const count = pdfInteger(dictionary.get('/N'));
      const first = pdfInteger(dictionary.get('/First'));
      if (
        unpacked.ref !== entry.stream ||
        dictionary.get('/Type') !== '/ObjStm' ||
        dictionary.has('/DecodeParms') ||
        count === undefined ||
        count > 4096 ||
        first === undefined ||
        first > bytes.length ||
        first > 64 * 1024
      )
        return undefined;
      const header = bytes.toString('latin1', 0, first).trim().split(/\s+/);
      if (header.length !== count * 2) return undefined;
      const objects: { id: number; start: number }[] = [];
      const ids = new Set<number>();
      let previousStart = -1;
      for (let i = 0; i < header.length; i += 2) {
        const id = pdfInteger(header[i]);
        const start = pdfInteger(header[i + 1]);
        if (
          id === undefined ||
          ids.has(id) ||
          start === undefined ||
          start <= previousStart ||
          first + start >= bytes.length
        )
          return undefined;
        ids.add(id);
        previousStart = start;
        objects.push({ id, start });
      }
      stream = { source: bytes.toString('latin1', first), objects };
      objectStreams.set(entry.stream, stream);
    }
    const object = stream.objects[entry.index];
    if (object === undefined || object.id + ':0' !== ref) return undefined;
    const end = stream.objects[entry.index + 1]?.start ?? stream.source.length;
    return end - object.start <= 8192
      ? pdfDictionary(stream.source.slice(object.start, end))
      : undefined;
  });
}

function isDocx(body: Buffer): boolean {
  const end = body.length - 22;
  if (end < 0 || body.readUInt32LE(end) !== 0x06054b50) return false;
  const count = body.readUInt16LE(end + 10);
  const central = body.readUInt32LE(end + 16);
  if (
    body.readUInt32LE(end + 4) !== 0 ||
    body.readUInt16LE(end + 8) !== count ||
    body.readUInt16LE(end + 20) !== 0 ||
    count < 3 ||
    count > MAX_ZIP_ENTRIES ||
    central + body.readUInt32LE(end + 12) !== end
  )
    return false;

  let cursor = central;
  let total = 0;
  const occupied: { start: number; end: number }[] = [];
  const names = new Set<string>();
  const manifests = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || body.readUInt32LE(cursor) !== 0x02014b50) return false;
    const flags = body.readUInt16LE(cursor + 8);
    const method = body.readUInt16LE(cursor + 10);
    const checksum = body.readUInt32LE(cursor + 16);
    const compressed = body.readUInt32LE(cursor + 20);
    const size = body.readUInt32LE(cursor + 24);
    const nameSize = body.readUInt16LE(cursor + 28);
    const start = body.readUInt32LE(cursor + 42);
    const next =
      cursor + 46 + nameSize + body.readUInt16LE(cursor + 30) + body.readUInt16LE(cursor + 32);
    total += size;
    if (
      total > MAX_EXPANDED_BYTES ||
      next > end ||
      nameSize === 0 ||
      nameSize > 255 ||
      (flags & ~0x0806) !== 0 ||
      (method !== 0 && method !== 8) ||
      body.readUInt16LE(cursor + 34) !== 0 ||
      (body.readUInt16LE(cursor + 40) & 0xf000) === 0xa000 ||
      start + 30 > central ||
      body.readUInt32LE(start) !== 0x04034b50 ||
      body.readUInt16LE(start + 6) !== flags ||
      body.readUInt16LE(start + 8) !== method ||
      body.readUInt32LE(start + 14) !== checksum ||
      body.readUInt32LE(start + 18) !== compressed ||
      body.readUInt32LE(start + 22) !== size ||
      body.readUInt16LE(start + 26) !== nameSize
    )
      return false;
    const nameBytes = body.subarray(cursor + 46, cursor + 46 + nameSize);
    if (!nameBytes.equals(body.subarray(start + 30, start + 30 + nameSize))) return false;
    const name = utf8.decode(nameBytes);
    const normalized = name.toLowerCase();
    if (
      !/^[\w./\-[\]]+$/.test(name) ||
      name.split('/').some((part) => part === '' || part === '..' || part === '.') ||
      names.has(normalized) ||
      /(?:^|\/)(?:vbaproject\.bin|activex|embeddings)(?:\/|$)/i.test(name)
    )
      return false;
    names.add(normalized);

    const begin = start + 30 + nameSize + body.readUInt16LE(start + 28);
    const finish = begin + compressed;
    if (finish > central) return false;
    occupied.push({ start, end: finish });
    cursor = next;
    const encoded = body.subarray(begin, finish);
    const decoded =
      method === 0 ? encoded : inflateRawSync(encoded, { maxOutputLength: Math.max(1, size) });
    if (decoded.length !== size || crc32(decoded) !== checksum) return false;
    if (normalized.endsWith('.xml') || normalized.endsWith('.rels')) {
      const xml = utf8.decode(decoded);
      if (
        hasTextControls(xml) ||
        /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) ||
        /<\?(?!xml\s)/i.test(xml)
      )
        return false;
      if (
        name === '[Content_Types].xml' ||
        name === '_rels/.rels' ||
        name === 'word/document.xml'
      ) {
        if (xml.length > 4 * 1024 * 1024) return false;
        manifests.set(name, xml);
      }
    }
  }
  occupied.sort((a, b) => a.start - b.start);
  let localEnd = 0;
  for (const part of occupied) {
    if (part.start !== localEnd) return false;
    localEnd = part.end;
  }
  return cursor === end && localEnd === central && hasWordManifests(manifests);
}

function hasWordManifests(parts: Map<string, string>): boolean {
  const types = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const officeDocument =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
  return (
    hasManifestPart(
      parts.get('[Content_Types].xml'),
      types,
      'Types',
      'Override',
      (tag) =>
        tag.attributes.PartName?.value === '/word/document.xml' &&
        tag.attributes.ContentType?.value ===
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    ) &&
    hasManifestPart(
      parts.get('_rels/.rels'),
      relationships,
      'Relationships',
      'Relationship',
      (tag) =>
        tag.attributes.Type?.value === officeDocument &&
        ['/word/document.xml', 'word/document.xml'].includes(tag.attributes.Target?.value ?? '') &&
        (tag.attributes.TargetMode === undefined || tag.attributes.TargetMode.value === 'Internal'),
    ) &&
    hasManifestPart(parts.get('word/document.xml'), word, 'document', 'body', () => true)
  );
}

function hasManifestPart(
  xml: string | undefined,
  namespace: string,
  root: string,
  child: string,
  matches: (tag: SaxesTagNS) => boolean,
): boolean {
  if (xml === undefined) return false;
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  let found = 0;
  parser.on('doctype', () => {
    throw new Error('DTD forbidden');
  });
  parser.on('opentag', (tag) => {
    depth++;
    if (depth > 128 || Object.keys(tag.attributes).length > 256)
      throw new Error('XML exceeds limits');
    if (depth === 1 && (tag.uri !== namespace || tag.local !== root))
      throw new Error('Wrong XML root');
    if (depth === 2 && tag.uri === namespace && tag.local === child && matches(tag)) found++;
  });
  parser.on('closetag', () => {
    depth--;
  });
  parser.write(xml).close();
  return found === 1;
}
