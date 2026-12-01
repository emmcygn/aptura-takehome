import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { UPLOAD_LIMITS } from '@aptura/ports';
import { EncryptedPdfError, isPdf } from './check-pdf.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function checkUploadBytes(bytes: Uint8Array, contentType: string, size: number): boolean {
  return inspectUploadBytes(bytes, contentType, size) === 'valid';
}

export type UploadInspection = 'valid' | 'invalid' | 'encrypted_pdf';

export function inspectUploadBytes(
  bytes: Uint8Array,
  contentType: string,
  size: number,
): UploadInspection {
  if (size !== bytes.byteLength || size < 1 || size > UPLOAD_LIMITS['staging/cv/'].maxBytes)
    return 'invalid';
  const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    let valid: boolean;
    switch (contentType) {
      case 'application/pdf':
        valid = isPdf(body);
        break;
      case DOCX:
        valid = isDocx(body);
        break;
      case 'text/plain': {
        const value = utf8.decode(body);
        valid =
          value.trim().length > 0 &&
          !value.trimStart().startsWith('%PDF-') &&
          !/%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(value.slice(0, 1040)) &&
          !hasTextControls(value);
        break;
      }
      default:
        return 'invalid';
    }
    return valid ? 'valid' : 'invalid';
  } catch (error) {
    // Bounds checks, decoding, and decompression can reject malformed input.
    return error instanceof EncryptedPdfError ? 'encrypted_pdf' : 'invalid';
  }
}

function hasTextControls(value: string, allowC1 = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
    if (code === 127 || (!allowC1 && code >= 128 && code <= 159)) return true;
  }
  return false;
}

function isDocx(body: Buffer): boolean {
  let end = body.length - 22;
  for (; end >= Math.max(0, body.length - 22 - 65535); end--) {
    if (
      body.readUInt32LE(end) === 0x06054b50 &&
      end + 22 + body.readUInt16LE(end + 20) === body.length
    )
      break;
  }
  if (end < Math.max(0, body.length - 22 - 65535)) return false;
  const count = body.readUInt16LE(end + 10);
  const central = body.readUInt32LE(end + 16);
  if (
    body.readUInt32LE(end + 4) !== 0 ||
    body.readUInt16LE(end + 8) !== count ||
    count < 3 ||
    count > MAX_ZIP_ENTRIES ||
    central + body.readUInt32LE(end + 12) !== end
  )
    return false;

  let cursor = central;
  let total = 0;
  const occupied: { start: number; end: number }[] = [];
  const names = new Set<string>();
  const parts = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || body.readUInt32LE(cursor) !== 0x02014b50) return false;
    const flags = body.readUInt16LE(cursor + 8);
    const method = body.readUInt16LE(cursor + 10);
    const descriptor = (flags & 8) !== 0;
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
      (flags & ~0x080e) !== 0 ||
      (method !== 0 && method !== 8) ||
      body.readUInt16LE(cursor + 34) !== 0 ||
      (body.readUInt16LE(cursor + 40) & 0xf000) === 0xa000 ||
      start + 30 > central ||
      body.readUInt32LE(start) !== 0x04034b50 ||
      body.readUInt16LE(start + 6) !== flags ||
      body.readUInt16LE(start + 8) !== method ||
      !zipLocalValue(body.readUInt32LE(start + 14), checksum, descriptor) ||
      !zipLocalValue(body.readUInt32LE(start + 18), compressed, descriptor) ||
      !zipLocalValue(body.readUInt32LE(start + 22), size, descriptor) ||
      body.readUInt16LE(start + 26) !== nameSize
    )
      return false;
    const nameBytes = body.subarray(cursor + 46, cursor + 46 + nameSize);
    if (!nameBytes.equals(body.subarray(start + 30, start + 30 + nameSize))) return false;
    const name = utf8.decode(nameBytes);
    const directory = name.endsWith('/');
    const normalized = wordPartName(directory ? name.slice(0, -1) : name);
    if (normalized === undefined || names.has(normalized) || (directory && size !== 0))
      return false;
    names.add(normalized);

    const begin = start + 30 + nameSize + body.readUInt16LE(start + 28);
    const finish = begin + compressed;
    let localEnd = finish;
    if (finish > central) return false;
    if (descriptor) {
      if (finish + 4 <= central && body.readUInt32LE(finish) === 0x08074b50) localEnd += 4;
      if (
        localEnd + 12 > central ||
        body.readUInt32LE(localEnd) !== checksum ||
        body.readUInt32LE(localEnd + 4) !== compressed ||
        body.readUInt32LE(localEnd + 8) !== size
      )
        return false;
      localEnd += 12;
    }
    occupied.push({ start, end: localEnd });
    cursor = next;
    const encoded = body.subarray(begin, finish);
    const decoded =
      method === 0 ? encoded : inflateRawSync(encoded, { maxOutputLength: Math.max(1, size) });
    if (decoded.length !== size || crc32(decoded) !== checksum) return false;
    if (!directory) parts.set(normalized, decoded);
  }
  occupied.sort((a, b) => a.start - b.start);
  let localEnd = 0;
  for (const part of occupied) {
    if (part.start !== localEnd) return false;
    localEnd = part.end;
  }
  return cursor === end && localEnd === central && hasWordManifests(parts);
}

function zipLocalValue(local: number, central: number, descriptor: boolean): boolean {
  return local === central || (descriptor && local === 0);
}

function decodeWordXml(bytes: Buffer): string {
  if ((bytes[0] === 255 && bytes[1] === 254) || (bytes[0] === 60 && bytes[1] === 0))
    return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  if ((bytes[0] === 254 && bytes[1] === 255) || (bytes[0] === 0 && bytes[1] === 60))
    return new TextDecoder('utf-16be', { fatal: true }).decode(bytes);
  return utf8.decode(bytes);
}

function checkWordXml(decoded: Buffer): string {
  const xml = decodeWordXml(decoded);
  if (hasTextControls(xml, true)) throw new Error('Unsafe Word XML');
  return xml;
}

function wordPartName(name: string): string | undefined {
  if (name === '[Content_Types].xml') return name.toLowerCase();
  const trash = /^\[trash\](?:\/|$)/i.exec(name)?.[0] ?? '';
  if (
    trash.length !== name.length &&
    !/^[a-z0-9._~!$&'()+,;:=@%/-]+$/i.test(name.slice(trash.length))
  )
    return undefined;
  const segments = name.split('/').map((part) => decodeURIComponent(part));
  const path = segments.join('/').toLowerCase();
  const embedding = segments.some((part) => part.toLowerCase() === 'embeddings');
  if (
    /^[a-z]:/i.test(path) ||
    (embedding &&
      !/^word\/(?:glossary\/)?embeddings(?:\/[^/]+\.(?:docx|dotx|pptx|potx|ppsx|sldx|xlsx|xltx))?$/.test(
        path,
      )) ||
    segments.some(
      (part) =>
        part === '' ||
        part.endsWith('.') ||
        /[/\\\t\r\n]/.test(part) ||
        hasTextControls(part) ||
        /%(?:2e|2f|5c)/i.test(part) ||
        /^(?:vbaproject\.bin|activex)$/i.test(part),
    )
  )
    return undefined;
  return path;
}

function hasWordManifests(parts: Map<string, Buffer>): boolean {
  const xml = (part: string) => {
    const bytes = parts.get(part);
    return bytes === undefined || bytes.length > 4 * 1024 * 1024 ? undefined : checkWordXml(bytes);
  };
  const types = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const strictWord = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
  const officeDocument =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
  const strictOfficeDocument =
    'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument';
  const mainType =
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
  let mainPart: string | undefined;
  const hasMain = hasManifestPart(xml('_rels/.rels'), [relationships], 'Relationships', (tag) => {
    if (
      tag.local !== 'Relationship' ||
      ![officeDocument, strictOfficeDocument].includes(tag.attributes.Type?.value ?? '')
    )
      return false;
    const value = tag.attributes.Target?.value;
    const target = value?.replace(/^\//, '');
    if (value !== undefined && /^[^/]*:/.test(value))
      throw new Error('External Word document target');
    if (
      target === undefined ||
      (tag.attributes.TargetMode !== undefined && tag.attributes.TargetMode.value !== 'Internal')
    )
      throw new Error('Invalid Word document target');
    mainPart = wordPartName(target);
    return mainPart !== undefined;
  });
  if (!hasMain || mainPart === undefined || /^word\/(?:glossary\/)?embeddings\//.test(mainPart))
    return false;
  const part = mainPart;
  const overrides: string[] = [];
  const defaults: string[] = [];
  hasManifestPart(xml('[content_types].xml'), [types], 'Types', (tag) => {
    const type = tag.attributes.ContentType?.value;
    if (type === undefined) return false;
    if (/macroenabled|vbaproject|activex|oleobject/i.test(type))
      throw new Error('Unsafe Word content type');
    const name = tag.attributes.PartName?.value;
    if (tag.local === 'Override' && name?.startsWith('/') && wordPartName(name.slice(1)) === part)
      overrides.push(type);
    const extension = tag.attributes.Extension?.value.toLowerCase();
    if (tag.local === 'Default' && extension !== undefined && part.endsWith('.' + extension))
      defaults.push(type);
    return false;
  });
  const declared = overrides.length > 0 ? overrides : defaults;
  if (
    declared.length !== 1 ||
    declared[0] !== mainType ||
    !hasManifestPart(xml(part), [word, strictWord], 'document', (tag) => tag.local === 'body')
  )
    return false;
  for (const [name, data] of parts) {
    if (
      name !== part &&
      name !== '_rels/.rels' &&
      name !== '[content_types].xml' &&
      /\.(?:xml|rels)$/.test(name)
    ) {
      parseWordXml(checkWordXml(data));
    }
  }
  return true;
}

function hasManifestPart(
  xml: string | undefined,
  namespaces: readonly string[],
  root: string,
  matches: (tag: SaxesTagNS) => boolean,
): boolean {
  if (xml === undefined) return false;
  let found = 0;
  let namespace: string | undefined;
  parseWordXml(xml, (tag, depth) => {
    if (depth === 1) {
      if (!namespaces.includes(tag.uri) || tag.local !== root) throw new Error('Wrong XML root');
      namespace = tag.uri;
    }
    if (depth === 2 && tag.uri === namespace && matches(tag)) found++;
  });
  return found === 1;
}

function parseWordXml(xml: string, manifestTag?: (tag: SaxesTagNS, depth: number) => void) {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  parser.on('doctype', () => {
    throw new Error('DTD forbidden');
  });
  if (manifestTag !== undefined) {
    parser.on('processinginstruction', () => {
      throw new Error('Unexpected Word processing instruction');
    });
  }
  parser.on('opentag', (tag) => {
    depth++;
    if (depth > 128 || Object.keys(tag.attributes).length > 256)
      throw new Error('XML exceeds limits');
    manifestTag?.(tag, depth);
  });
  parser.on('closetag', () => {
    depth--;
  });
  parser.write(xml).close();
}
