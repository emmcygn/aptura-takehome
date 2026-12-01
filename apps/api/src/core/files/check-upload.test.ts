import { deflateRawSync, deflateSync, crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkUploadBytes, inspectUploadBytes } from './check-upload.js';

import { PDF, smallPdf } from './file-test-fixtures.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const contentTypes =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const relationship =
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
const main =
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>';
const document = {
  '[Content_Types].xml': contentTypes,
  '_rels/.rels': relationship,
  'word/document.xml': main,
};

function zip(parts: Record<string, string | Buffer>, descriptor = false): Buffer {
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
    const footer = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      header.writeUInt16LE(8, 6);
      footer.writeUInt32LE(0x08074b50);
      header.copy(footer, 4, 14, 26);
    }
    local.push(header, file, compressed, footer);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4, 30);
    if (descriptor) header.fill(0, 14, 26);
    central.writeUInt32LE(offset, 42);
    directory.push(central, file);
    offset += header.length + file.length + compressed.length + footer.length;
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

function updatePdf(original: Buffer, object: number, value: string): Buffer {
  const previous = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(original.toString('latin1'))?.[1];
  if (previous === undefined) throw new Error('Missing previous xref');
  const update = `${object} 0 obj\n${value}\nendobj\n`;
  return Buffer.concat([
    original,
    Buffer.from(
      update +
        `xref\n${object} 1\n${String(original.length).padStart(10, '0')} 00000 n \n` +
        `trailer\n<< /Size 4 /Root 1 0 R /Prev ${previous} >>\n` +
        `startxref\n${original.length + update.length}\n%%EOF\n`,
    ),
  ]);
}

function stream(body: Buffer, options: string): Buffer {
  return Buffer.concat([
    Buffer.from(`<< ${options} /Length ${body.length} >>\nstream\n`),
    body,
    Buffer.from('\nendstream\nendobj\n'),
  ]);
}

function ascii85(bytes: Uint8Array): Buffer<ArrayBuffer> {
  let encoded = '';
  for (let offset = 0; offset < bytes.length; offset += 4) {
    const group = Buffer.alloc(4);
    const source = bytes.subarray(offset, offset + 4);
    group.set(source);
    const length = source.length;
    let value = group.readUInt32BE();
    let digits = '';
    for (let digit = 0; digit < 5; digit++) {
      digits = String.fromCharCode(33 + (value % 85)) + digits;
      value = Math.floor(value / 85);
    }
    encoded += digits.slice(0, length + 1);
  }
  return Buffer.from(encoded + '~>');
}

function lzwLiteralCodes(bytes: Uint8Array): Buffer<ArrayBuffer> {
  // Fewer than 254 literal bytes, so the LZW codes stay nine bits wide.
  const codes = [256, ...bytes, 257];
  const encoded = Buffer.alloc(Math.ceil((codes.length * 9) / 8));
  codes.forEach((value, index) => {
    for (let bit = 0; bit < 9; bit++) {
      const at = index * 9 + bit;
      encoded[at >> 3] = (encoded[at >> 3] ?? 0) | (((value >> (8 - bit)) & 1) << (7 - (at % 8)));
    }
  });
  return encoded;
}

function streamPdf(encoding: 'png' | 'tiff' | 'run-length' | 'over-limit' = 'png'): Buffer {
  const header = Buffer.from('%PDF-1.7\n');
  const objects = Buffer.concat([
    header,
    Buffer.from('1 0 obj\n'),
    stream(
      Buffer.from(
        '2 0 3 33 4 76 << /Type /Catalog /Pages 3 0 R >>' +
          '<< /Type /Pages /Count 1 /Kids [4 0 R] >>  ' +
          '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 300 300] >>',
      ),
      '/Type /ObjStm /N 3 /First 14',
    ),
  ]);
  const rows = Buffer.alloc(6 * 5);
  const entries = [
    [0, 0, 65535],
    [1, header.length, 0],
    [2, 1, 0],
    [2, 1, 1],
    [2, 1, 2],
    [1, objects.length, 0],
  ];
  entries.forEach(([kind = 0, first = 0, second = 0], index) => {
    rows.writeUInt8(kind, index * 5);
    rows.writeUInt16BE(first, index * 5 + 1);
    rows.writeUInt16BE(second, index * 5 + 3);
  });
  const predicted = Buffer.concat(
    entries.map((_, index) =>
      Buffer.from([
        2,
        ...Array.from(
          rows.subarray(index * 5, index * 5 + 5),
          (byte, col) => (byte - (rows[(index - 1) * 5 + col] ?? 0)) & 255,
        ),
      ]),
    ),
  );
  let encoded = Buffer.from(deflateSync(predicted).toString('hex') + '>');
  let filter =
    '/Filter [/ASCIIHexDecode /FlateDecode] /DecodeParms [null << /Predictor 12 /Columns 5 >>]';
  if (encoding === 'tiff') {
    const differences = rows.map(
      (byte, index) => (byte - (index % 5 === 0 ? 0 : rows.readUInt8(index - 1))) & 255,
    );
    encoded = ascii85(lzwLiteralCodes(differences));
    filter =
      '/Filter [/ASCII85Decode /LZWDecode] /DecodeParms [null << /Predictor 2 /Columns 5 >>]';
  } else if (encoding === 'run-length') {
    encoded = Buffer.concat([Buffer.from([rows.length - 1]), rows, Buffer.from([128])]);
    filter = '/Filter /RunLengthDecode';
  } else if (encoding === 'over-limit') {
    encoded = deflateSync(Buffer.alloc(8 * 1024 * 1024 + 1));
    filter = '/Filter /FlateDecode';
  }
  const xref = Buffer.concat([
    Buffer.from('5 0 obj\n'),
    stream(encoded, `/Type /XRef /Size 6 /Root 2 0 R /W [1 2 2] ${filter}`),
  ]);
  return Buffer.concat([objects, xref, Buffer.from(`startxref\n${objects.length}\n%%EOF\n`)]);
}

function hybridPdf(): Buffer {
  // A classic reader can resolve the catalog and pages. The supplemental xref
  // adds the metadata object from an object stream.
  const classic = smallPdf().toString('latin1').replace('%PDF-1.4', '%PDF-1.7');
  const tableStart = classic.indexOf('xref\n');
  const objects = Buffer.concat([
    Buffer.from(classic.slice(0, tableStart) + '4 0 obj\n'),
    stream(Buffer.from('5 0 << /Title (Synthetic CV) >>'), '/Type /ObjStm /N 1 /First 4'),
  ]);
  const supplemental = Buffer.concat([
    Buffer.from('6 0 obj\n'),
    stream(Buffer.from([2, 4, 0]), '/Type /XRef /Size 7 /W [1 1 1] /Index [5 1] /Info 5 0 R'),
  ]);
  const metadataEntries = `4 1\n${String(tableStart).padStart(10, '0')} 00000 n \n6 1\n${String(objects.length).padStart(10, '0')} 00000 n \n`;
  const table = classic
    .slice(tableStart)
    .replace('trailer\n', metadataEntries + 'trailer\n')
    .replace('/Size 4', `/Size 7 /XRefStm ${objects.length}`)
    .replace(/startxref\n\d+/, `startxref\n${objects.length + supplemental.length}`);
  return Buffer.concat([objects, supplemental, Buffer.from(table)]);
}

function linearizedPdf(): Buffer {
  const header = '%PDF-1.4\n';
  const fixed = (value: number) => String(value).padStart(10, '0');
  const entry = (offset: number) => fixed(offset) + ' 00000 n \n';
  const parameters = (
    length: number,
    hint: number,
    hintLength: number,
    end: number,
    main: number,
  ) =>
    `4 0 obj\n<< /Linearized 1 /L ${fixed(length)} /H [${fixed(hint)} ${fixed(hintLength)}] /O 7 /E ${fixed(end)} /N 1 /T ${fixed(main)} >>\nendobj\n`;
  const first = header.length + parameters(0, 0, 0, 0, 0).length;
  const firstXref = (catalog: number, hint: number, page: number, content: number, main: number) =>
    'xref\n4 5\n' +
    entry(header.length) +
    entry(catalog) +
    entry(hint) +
    entry(page) +
    entry(content) +
    `trailer\n<< /Size 9 /Root 5 0 R /Prev ${fixed(main)} >>\nstartxref\n0\n%%EOF\n`;
  const catalog = '5 0 obj\n<< /Type /Catalog /Pages 1 0 R >>\nendobj\n';
  const page =
    '7 0 obj\n<< /Type /Page /Parent 1 0 R /MediaBox [0 0 300 300] /Contents 8 0 R >>\nendobj\n';
  const content = Buffer.concat([Buffer.from('8 0 obj\n'), stream(Buffer.from('q Q\n'), '')]);
  const catalogOffset = first + firstXref(0, 0, 0, 0, 0).length;
  const hintOffset = catalogOffset + catalog.length;
  // Page-offset hints (36 bytes), shared-object header (24 bytes) and signature flag.
  const hints = Buffer.alloc(61);
  hints.writeUInt32BE(2, 0);
  hints.writeUInt32BE(hintOffset, 4);
  hints.writeUInt32BE(page.length + content.length, 10);
  hints.writeUInt32BE(page.length, 16);
  hints.writeUInt32BE(content.length, 22);
  hints.writeUInt16BE(1, 34);
  hints.writeUInt32BE(7, 36);
  hints.writeUInt32BE(hintOffset, 40);
  hints.writeUInt32BE(1, 44);
  hints.writeUInt32BE(1, 48);
  hints.writeUInt32BE(page.length, 54);
  const hint = Buffer.concat([Buffer.from('6 0 obj\n'), stream(hints, '/S 36')]);
  const pageOffset = hintOffset + hint.length;
  const contentOffset = pageOffset + page.length;
  const firstPageEnd = contentOffset + content.length;
  const pages = '1 0 obj\n<< /Type /Pages /Count 1 /Kids [7 0 R] >>\nendobj\n';
  const mainXref = firstPageEnd + pages.length;
  const mainStart = 'xref\n0 4\n';
  const main =
    mainStart +
    '0000000000 65535 f \n' +
    entry(firstPageEnd) +
    '0000000003 00000 f \n0000000000 00000 f \ntrailer\n<< /Size 4 >>\n' +
    `startxref\n${first}\n%%EOF\n`;
  return Buffer.concat([
    Buffer.from(
      header +
        parameters(
          mainXref + main.length,
          hintOffset,
          hint.length,
          firstPageEnd,
          mainXref + mainStart.length,
        ) +
        firstXref(catalogOffset, hintOffset, pageOffset, contentOffset, mainXref) +
        catalog,
    ),
    hint,
    Buffer.from(page),
    content,
    Buffer.from(pages + main),
  ]);
}

describe('checking upload bytes', () => {
  it('requires a structurally recognizable PDF and exact declared size', () => {
    const pdf = smallPdf();
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
    expect(checkUploadBytes(pdf, PDF, pdf.length - 1)).toBe(false);
    for (const bad of [
      Buffer.from('%PDF-1.7\n%%EOF'),
      pdf.subarray(0, -8),
      Buffer.concat([pdf, Buffer.alloc(2048, 0x78)]),
    ]) {
      expect(checkUploadBytes(bad, PDF, bad.length)).toBe(false);
    }
  });

  it('accepts small amounts of data around a PDF', () => {
    const pdf = Buffer.concat([Buffer.from('prefix\n'), smallPdf(), Buffer.from('extra')]);
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
  });

  it('follows incremental revisions, using the newest version of each object', () => {
    const newest = updatePdf(
      updatePdf(
        updatePdf(smallPdf(), 1, '<< /Type /Catalog /Pages 2 0 R >>'),
        1,
        '<< /Type /Catalog /Pages 9 0 R >>',
      ),
      1,
      '<< /Type /Catalog /Pages 2 0 R >>',
    );
    expect(checkUploadBytes(newest, PDF, newest.length)).toBe(true);
    const wrongRoot = updatePdf(newest, 1, '<< /Type /Catalog /Pages 9 0 R >>');
    expect(checkUploadBytes(wrongRoot, PDF, wrongRoot.length)).toBe(false);
    const freed = Buffer.from(
      newest
        .toString()
        .replace(/(\d{10}) 00000 n(?= \ntrailer[^]*?%%EOF\n$)/g, (entry, offset: string) =>
          offset === String(newest.lastIndexOf('1 0 obj')).padStart(10, '0')
            ? '0000000000 00001 f'
            : entry,
        ),
    );
    expect(checkUploadBytes(freed, PDF, freed.length)).toBe(false);
    const lastOffset = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(newest.toString())?.[1];
    const cycle = Buffer.from(
      newest
        .toString()
        .replace(/\/Prev \d+(?= >>\nstartxref\n\d+\n%%EOF\s*$)/, `/Prev ${lastOffset}`),
    );
    expect(checkUploadBytes(cycle, PDF, cycle.length)).toBe(false);
  });

  it('accepts cross-reference and object streams with PNG prediction and chained filters', () => {
    const pdf = streamPdf();
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
  });

  it('validates both sections of a hybrid cross-reference', () => {
    const pdf = hybridPdf();
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
    const invalid = Buffer.from(
      pdf.toString('latin1').replace(/\/XRefStm \d+/, '/XRefStm 0'),
      'latin1',
    );
    expect(checkUploadBytes(invalid, PDF, invalid.length)).toBe(false);
  });

  it.each(['tiff', 'run-length'] as const)(
    'accepts structural streams encoded with %s',
    (encoding) => {
      const pdf = streamPdf(encoding);
      expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
    },
  );

  it('refuses structural bytes that inflate past their budget', () => {
    const pdf = streamPdf('over-limit');
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(false);
  });

  it('accepts a linearized PDF with a forward main cross-reference pointer', () => {
    const pdf = linearizedPdf();
    expect(checkUploadBytes(pdf, PDF, pdf.length)).toBe(true);
  });

  it('reports encrypted PDFs with a fixed result', () => {
    const pdf = Buffer.from(
      smallPdf().toString().replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 4 0 R'),
    );
    expect(inspectUploadBytes(pdf, PDF, pdf.length)).toBe('encrypted_pdf');
  });

  it.each([false, true])(
    'accepts Strict Word with an alternate main part (manifest last=%s)',
    (last) => {
      const part = 'text/CV%20(final)+v1.xml';
      const declarations = {
        '[Content_Types].xml': contentTypes.replace('word/document.xml', part),
        '_rels/.rels': relationship
          .replace('word/document.xml', '/' + part)
          .replace(
            'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
            'http://purl.oclc.org/ooxml/officeDocument/relationships',
          ),
      };
      const payload = {
        [part]: main.replace(
          'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
          'http://purl.oclc.org/ooxml/wordprocessingml/main',
        ),
      };
      const docx = zip(last ? { ...payload, ...declarations } : { ...declarations, ...payload });
      expect(checkUploadBytes(docx, DOCX, docx.length)).toBe(true);
    },
  );

  it('accepts an explicitly typed Word main part with no XML filename extension', () => {
    const path = 'parts/Main+R%C3%A9sum%C3%A9';
    const docx = zip({
      [path]: main,
      '[Content_Types].xml': contentTypes.replace('word/document.xml', path),
      '_rels/.rels': relationship.replace('word/document.xml', path),
    });
    expect(checkUploadBytes(docx, DOCX, docx.length)).toBe(true);
  });

  it('accepts Word XML in UTF-16 with ZIP data descriptors and default content typing', () => {
    const typed = contentTypes.replace(
      '<Override PartName="/word/document.xml"',
      '<Default Extension="xml"',
    );
    const body = Buffer.concat([Buffer.from([255, 254]), Buffer.from(main, 'utf16le')]);
    const docx = zip(
      { ...document, '[Content_Types].xml': typed, 'word/document.xml': body },
      true,
    );
    expect(checkUploadBytes(docx, DOCX, docx.length)).toBe(true);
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

  it('checks documents in a bounded worker and respects cancellation', async () => {
    const { verifyUploadInWorker } = await import('./verify-upload.js');
    const pdf = smallPdf();
    const signal = new AbortController().signal;
    await expect(verifyUploadInWorker(pdf, PDF, pdf.length, signal)).resolves.toBe('valid');
    await expect(verifyUploadInWorker(pdf, PDF, pdf.length - 1, signal)).resolves.toBe('invalid');
    const cancelled = new AbortController();
    const checking = verifyUploadInWorker(pdf, PDF, pdf.length, cancelled.signal);
    cancelled.abort();
    await expect(checking).rejects.toThrow('Document check unavailable');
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
