import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';
import { UPLOAD_LIMITS } from '@aptura/ports';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function checkUploadBytes(bytes: Uint8Array, contentType: string, size: number): boolean {
  if (size !== bytes.byteLength || size < 1 || size > UPLOAD_LIMITS['cv/'].maxBytes) return false;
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

  // PDF streams are opaque here. Inspect the cross-reference structure without
  // expanding content or resolving links. Strand 2 owns bounded extraction.
  const crossReference = body.toString('latin1', offset, endOffset);
  if (!crossReference.startsWith('xref')) {
    const streamStart = crossReference.indexOf('stream');
    if (streamStart < 0 || streamStart > 8192) return false;
    const dictionary = crossReference.slice(0, streamStart);
    const length = /\/Length\s+(\d{1,10})\b/.exec(dictionary)?.[1];
    const start = /^(?:\r\n|\n)/.exec(crossReference.slice(streamStart + 6, streamStart + 8));
    if (length === undefined || start === null || Number(length) < 1) return false;
    const stop = streamStart + 6 + start[0].length + Number(length);
    return (
      /^\d{1,10}[ \t]+\d{1,5}[ \t]+obj\s*<</.test(dictionary) &&
      /\/Type\s*\/XRef\b/.test(dictionary) &&
      hasPdfRoot(dictionary) &&
      /\/W\s*\[\s*\d{1,2}\s+\d{1,2}\s+\d{1,2}\s*\]/.test(dictionary) &&
      /^(?:\r\n?|\n)?endstream\s+endobj\s*$/.test(crossReference.slice(stop))
    );
  }

  const line = /([^\r\n]*)(?:\r\n?|\n|$)/y;
  const nextLine = () => line.exec(crossReference)?.[1];
  if (nextLine()?.trimEnd() !== 'xref') return false;
  const objects = new Map<string, number>();
  let entries = 0;
  while (line.lastIndex < crossReference.length) {
    const current = nextLine();
    if (current?.trim() === 'trailer') {
      const trailer = crossReference.slice(line.lastIndex);
      if (trailer.length > 8192 || !hasPdfRoot(trailer)) return false;
      const root = /\/Root\s+(\d{1,10})\s+(\d{1,5})\s+R\b/.exec(trailer);
      const catalogOffset = objects.get(Number(root?.[1]) + ':' + Number(root?.[2]));
      if (catalogOffset === undefined) return false;
      const catalog = body.toString(
        'latin1',
        catalogOffset,
        Math.min(catalogOffset + 8192, offset),
      );
      const endObject = catalog.indexOf('endobj');
      return endObject !== -1 && /\/Type\s*\/Catalog\b/.test(catalog.slice(0, endObject));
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

function hasPdfRoot(dictionary: string): boolean {
  return (
    /^\s*<<[\s\S]*>>\s*$/.test(dictionary.replace(/^\d+\s+\d+\s+obj\s*/, '')) &&
    /\/Root\s+\d{1,10}\s+\d{1,5}\s+R\b/.test(dictionary) &&
    /\/Size\s+[1-9]\d{0,9}\b/.test(dictionary) &&
    !/\/Encrypt\b/.test(dictionary)
  );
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
        if (xml.length > 4 * 1024 * 1024 || !hasBalancedXml(xml)) return false;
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
  const types = parts.get('[Content_Types].xml') ?? '';
  const rels = parts.get('_rels/.rels') ?? '';
  const main = parts.get('word/document.xml') ?? '';
  const wordRelationship = Array.from(rels.matchAll(/<Relationship\s[^<>]*\/>/g)).some(
    ([tag]) =>
      /\bType\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/officeDocument["']/.test(
        tag,
      ) &&
      /\bTarget\s*=\s*["']word\/document\.xml["']/.test(tag) &&
      !/\bTargetMode\b/.test(tag),
  );
  return (
    /^\s*(?:<\?xml[^?]*\?>\s*)?<Types\b[^<>]*xmlns\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/package\/2006\/content-types["'][^<>]*>[\s\S]*<\/Types>\s*$/.test(
      types,
    ) &&
    /<Override\s(?=[^<>]*\bPartName\s*=\s*["']\/word\/document\.xml["'])(?=[^<>]*\bContentType\s*=\s*["']application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml["'])[^<>]*\/>/.test(
      types,
    ) &&
    /^\s*(?:<\?xml[^?]*\?>\s*)?<Relationships\b[^<>]*xmlns\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/package\/2006\/relationships["'][^<>]*>[\s\S]*<\/Relationships>\s*$/.test(
      rels,
    ) &&
    wordRelationship &&
    /^\s*(?:<\?xml[^?]*\?>\s*)?<w:document\b[^<>]*xmlns:w\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/wordprocessingml\/2006\/main["'][^<>]*>\s*<w:body(?:\s|\/?>)[\s\S]*<\/w:document>\s*$/.test(
      main,
    )
  );
}

// Format recognition only. Match XML element boundaries in the required
// manifests without resolving namespace imports, entities, or relationships.
function hasBalancedXml(xml: string): boolean {
  const parts =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml\s+[^?]*\?>|<\/?[A-Za-z_][\w.:-]*(?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy;
  const openTags: string[] = [];
  let offset = 0;
  let roots = 0;
  while (offset < xml.length) {
    const token = parts.exec(xml)?.[0];
    if (token === undefined) return false;
    offset += token.length;
    if (token.startsWith('<!--') || token.startsWith('<?xml')) continue;
    if (token.startsWith('<![CDATA[')) {
      if (openTags.length === 0) return false;
      continue;
    }
    if (!token.startsWith('<')) {
      if (openTags.length === 0 && token.trim() !== '') return false;
      continue;
    }
    const name = /^<\/?([\w.:-]+)/.exec(token)?.[1];
    if (name === undefined) return false;
    if (token.startsWith('</')) {
      if (!/^<\/[\w.:-]+\s*>$/.test(token) || openTags.pop() !== name) return false;
      continue;
    }
    if (openTags.length === 0) roots++;
    if (!token.endsWith('/>')) openTags.push(name);
    if (openTags.length > 128 || roots > 1) return false;
  }
  return roots === 1 && openTags.length === 0;
}
