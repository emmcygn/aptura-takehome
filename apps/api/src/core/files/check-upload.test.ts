import { deflateRawSync, crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkUploadBytes } from './check-upload.js';

import { PDF, smallPdf } from './file-test-fixtures.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const contentTypes =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const relationship =
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
const main =
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>';
const document = {
  '[Content_Types].xml': contentTypes,
  '_rels/.rels': relationship,
  'word/document.xml': main,
};

function zip(parts: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(parts)) {
    const body = Buffer.from(value);
    const compressed = deflateRawSync(body);
    const file = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(body), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(file.length, 26);
    local.push(header, file, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    directory.push(central, file);
    offset += header.length + file.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, central, end]);
}

describe('checking upload bytes', () => {
  it('requires a structurally recognizable PDF and exact declared size', () => {
    const pdf = smallPdf();
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
    expect(checkUploadBytes(pdf, PDF, pdf.length - 1)).toBe(false);
    for (const bad of [
      Buffer.from('%PDF-1.7\n%%EOF'),
      pdf.subarray(0, -8),
      Buffer.concat([pdf, Buffer.from('extra')]),
    ]) {
      expect(checkUploadBytes(bad, PDF, bad.length)).toBe(false);
    }
  });

  it('requires the classic cross-reference root to point to an actual catalog', () => {
    const pdf = Buffer.from(smallPdf().toString().replace('/Root 1 0 R', '/Root 9 0 R'));
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(false);
  });

  it('requires a real page reachable from the catalog and rejects a cyclic tree', () => {
    const valid = smallPdf();
    for (const invalid of [
      valid.toString().replace('/Pages 2 0 R', '            '),
      valid.toString().replace('/Kids [3 0 R]', '/Kids [2 0 R]'),
      valid.toString().replace('/Kids [3 0 R]', '/Kids [9 0 R]'),
    ]) {
      const bytes = Buffer.from(invalid);
      expect(checkUploadBytes(bytes, PDF, bytes.length)).toBe(false);
    }
  });

  it('accepts a standard Word document using an alternate namespace prefix', () => {
    const valid = zip({
      ...document,
      'word/document.xml': main
        .replaceAll('w:', 'word:')
        .replace('xmlns:w=', 'xmlns:word=')
        .replace(
          '<word:body/>',
          '<word:body><word:p><word:r><word:t>Hello &amp; welcome</word:t></word:r></word:p></word:body>',
        ),
    });
    expect(checkUploadBytes(valid, DOCX, valid.length)).toBe(true);
  });

  it('rejects Word manifest declarations in comments, CDATA and foreign namespaces', () => {
    const commented = (xml: string, tag: string) =>
      xml.replace(new RegExp(`<${tag} [^<>]*/>`), '<!--$&-->');
    for (const invalid of [
      zip({
        ...document,
        '[Content_Types].xml': commented(contentTypes, 'Override'),
        '_rels/.rels': commented(relationship, 'Relationship'),
      }),
      zip({
        ...document,
        '_rels/.rels': relationship.replace(/<Relationship [^<>]*\/>/, '<![CDATA[$&]]>'),
      }),
      zip({
        ...document,
        '[Content_Types].xml': contentTypes.replace('<Override ', '<Override xmlns="urn:foreign" '),
      }),
      zip({ ...document, '_rels/.rels': relationship.replace('Id="rId1"', 'Id="&undeclared;"') }),
    ]) {
      expect(checkUploadBytes(invalid, DOCX, invalid.length)).toBe(false);
    }
  });

  it('accepts a PDF saved with compressed cross-reference and page objects', () => {
    // A one-page PDF generated by pdf-lib with default save options.
    const pdf = Buffer.from(
      'JVBERi0xLjcKJYGBgYEKCjUgMCBvYmoKPDwKL0ZpbHRlciAvRmxhdGVEZWNvZGUKL0xlbmd0aCAxMDIKPj4Kc3RyZWFtCnicK+RyCuEyUADBonQufY/UnLLUkszkRF1zA0sLEwsDcwtLBSMThZA0LhDpw2UIVgohQ3K5bEwMzVyNDMzczI3MTMwszVzNDM2NzC2NDEwNTExMzOwUQrK4QrS4XEO4ArkALq0XfwplbmRzdHJlYW0KZW5kb2JqCgo2IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9UeXBlIC9PYmpTdG0KL04gNAovRmlyc3QgMjAKL0xlbmd0aCAyMzAKPj4Kc3RyZWFtCnicVY9hawIxDIa/91fkD4z09OROEEHFbSCyoYMNxj7Uu3BUpB02N9y/X1JviJRA875vwpMCLIygLGEMVQ0ljCYVzGYG336/CfDVdZQMbnyb4FMiFnbwZXAV+8BQmPnc3LIrx+4UO3MdgkLD9wk11D6TTmcfd5Rif25kQHOPURz9PNPph9g37qGy07qsbVVPhW5YiR8vhyM1Oart+sJPe3ZMg6DallrvlvEi3Fbe2F5L6BchRNZ78iWBhUa7yXDdHbICGdz3B86tioXBpUuUUW+cAhGa2PrQAb77sAjJ/wu68Q/vbWLPCmVuZHN0cmVhbQplbmRvYmoKCjcgMCBvYmoKPDwKL1NpemUgOAovUm9vdCAyIDAgUgovRmlsdGVyIC9GbGF0ZURlY29kZQovVHlwZSAvWFJlZgovTGVuZ3RoIDM4Ci9XIFsgMSAyIDIgXQovSW5kZXggWyAwIDggXQo+PgpzdHJlYW0KeJwVxLENACAIALCCiYuL/z/DaSgdiu60mWLKaYVLqF8eHlOiAwQKZW5kc3RyZWFtCmVuZG9iagoKc3RhcnR4cmVmCjUyMwolJUVPRg==',
      'base64',
    );
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
  });

  it('allows UTF-8 text and refuses corrupt text, controls and documents disguised as text', () => {
    const good = Buffer.from('José\nData engineering\t2026');
    expect(checkUploadBytes(good, 'text/plain', good.length)).toBe(true);
    for (const bad of [
      Buffer.from([255]),
      Buffer.from('invalid\0text'),
      smallPdf(),
      zip(document),
      Buffer.from('  '),
    ]) {
      expect(checkUploadBytes(bad, 'text/plain', bad.length)).toBe(false);
    }
  });

  it('requires a bounded Word package with consistent ZIP metadata', () => {
    const valid = zip(document);
    expect(checkUploadBytes(valid, DOCX, valid.length)).toBe(true);
    const damaged = Buffer.from(valid);
    const byte = 30 + '[Content_Types].xml'.length;
    damaged[byte] = damaged.readUInt8(byte) ^ 0xff;
    for (const bad of [
      zip({ 'word/document.xml': main }),
      zip({ ...document, '../outside.xml': main }),
      zip({ ...document, 'word/vbaProject.bin': 'macro' }),
      zip({ ...document, 'word/document.xml': '<!DOCTYPE document>' + main }),
      zip({
        ...document,
        '_rels/.rels': relationship.replace(' Target=', ' TargetMode="External" Target='),
      }),
      zip({ ...document, 'word/large.xml': 'a'.repeat(32 * 1024 * 1024) }),
      damaged,
    ]) {
      expect(checkUploadBytes(bad, DOCX, bad.length)).toBe(false);
    }
  });
});
