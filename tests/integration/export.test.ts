/**
 * Excel and password-protected exports. The files are decrypted here with code written from the
 * specifications (ISO 32000-2 §7.6.4, MS-OFFCRYPTO, MS-CFB), independent of the writers; the
 * same files were also checked with qpdf, pypdf, msoffcrypto-tool and Microsoft Excel (see
 * docs/testing.md).
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { XSheet } from '@shared/exportTables';
import { compoundFile, encryptOfficeFile, passwordHash } from '../../src/main/export/officeCrypto';
import { encryptPdf, hashR6, passwordBytes, PdfEncryptError } from '../../src/main/export/pdfEncrypt';
import { colName, writeXlsx, xmlText } from '../../src/main/export/xlsx';
import { zip } from '../../src/main/export/zip';

// ───────────── ZIP / XLSX ─────────────

/** Reads a ZIP file via its central directory. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(local + 26);
    const data = buf.subarray(local + 30 + lnlen, local + 30 + lnlen + csize);
    const plain = method === 8 ? zlib.inflateRawSync(data) : data;
    expect(zlib.crc32(plain)).toBe(crc);
    out.set(name, plain);
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

const sheet: XSheet = {
  name: 'Ergebnisse',
  headerRows: 1,
  widths: [5, 20],
  rows: [
    [{ t: 's', v: 'Nr', bold: true }, { t: 's', v: 'Name', bold: true }, { t: 's', v: 'Note' }],
    [{ t: 'n', v: 1, fmt: 'int' }, { t: 's', v: 'Müller <&> "Jr" \u0007' }, { t: 'n', v: 2.4, fmt: 'dec1' }],
    [{ t: 'n', v: 2, fmt: 'int' }, { t: 's', v: '=SUMME(A1)' }, null, { t: 'n', v: 0.5, fmt: 'pct1' }, { t: 'n', v: Number.NaN, fmt: 'general' }],
  ],
};

describe('xlsx', () => {
  it('a valid package: parts, shared strings escaped, numbers, formats, frozen heading', () => {
    const files = unzip(writeXlsx([sheet, { ...sheet, name: 'Auswertung', headerRows: 0 }]));
    expect([...files.keys()]).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'docProps/app.xml',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/sharedStrings.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ]);
    const sst = files.get('xl/sharedStrings.xml')!.toString('utf8');
    expect(sst).toContain('<t xml:space="preserve">Müller &lt;&amp;&gt; &quot;Jr&quot; </t>');
    // Text that looks like a formula stays text (string cell, no <f>)
    expect(sst).toContain('=SUMME(A1)');
    const s1 = files.get('xl/worksheets/sheet1.xml')!.toString('utf8');
    expect(s1).not.toContain('<f>');
    expect(s1).toContain('<pane xSplit="0" ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    expect(s1).toContain('<c r="C2" s="4"><v>2.4</v></c>');
    expect(s1).toContain('<c r="D3" s="6"><v>0.5</v></c>');
    expect(s1).not.toContain('r="E3"');
    expect(s1).toContain('<c r="A1" t="s" s="2"><v>0</v></c>');
    expect(s1).toContain('tabSelected="1"');
    expect(files.get('xl/worksheets/sheet2.xml')!.toString('utf8')).not.toContain('<pane');
    const wb = files.get('xl/workbook.xml')!.toString('utf8');
    expect(wb).toContain('<sheet name="Ergebnisse" sheetId="1" r:id="rId1"/><sheet name="Auswertung" sheetId="2" r:id="rId2"/>');
    // No personal metadata (author, last modified by) in the package
    for (const [, b] of files) expect(b.toString('utf8')).not.toMatch(/creator|lastModifiedBy/i);
    expect(() => writeXlsx([])).toThrow();
  });

  it('XML text and column names', () => {
    expect(xmlText('a\tb\nc\u0000d￾e\uD800f😀')).toBe('a\tb\ncdef😀');
    expect([0, 25, 26, 51, 52, 701, 702].map(colName)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA']);
  });

  it('zip of an empty file and a date before 1980', () => {
    const files = unzip(zip([{ name: 'leer.txt', data: Buffer.alloc(0) }], new Date(1970, 0, 1)));
    expect(files.get('leer.txt')?.length).toBe(0);
  });
});

// ───────────── Compound file + Agile Encryption ─────────────

/** Reads the streams of the root storage of a compound file (version 3). */
function readCfb(buf: Buffer): Map<string, Buffer> {
  expect(buf.subarray(0, 8).toString('hex')).toBe('d0cf11e0a1b11ae1');
  const sector = 1 << buf.readUInt16LE(30);
  const mini = 1 << buf.readUInt16LE(32);
  const cutoff = buf.readUInt32LE(56);
  const nFat = buf.readUInt32LE(44);
  const fat: number[] = [];
  for (let i = 0; i < nFat; i++) {
    const s = buf.readUInt32LE(76 + i * 4);
    for (let k = 0; k < sector / 4; k++) fat.push(buf.readUInt32LE(512 + s * sector + k * 4));
  }
  const chain = (start: number): Buffer => {
    const parts: Buffer[] = [];
    for (let s = start; s !== 0xfffffffe; s = fat[s] as number) parts.push(buf.subarray(512 + s * sector, 512 + (s + 1) * sector));
    return Buffer.concat(parts);
  };
  const dir = chain(buf.readUInt32LE(48));
  const entries = Array.from({ length: dir.length / 128 }, (_, i) => {
    const e = dir.subarray(i * 128, (i + 1) * 128);
    const len = e.readUInt16LE(64);
    return { name: e.subarray(0, Math.max(0, len - 2)).toString('utf16le'), type: e.readUInt8(66), left: e.readUInt32LE(68), right: e.readUInt32LE(72), child: e.readUInt32LE(76), start: e.readUInt32LE(116), size: e.readUInt32LE(120) };
  });
  const root = entries[0]!;
  expect(root.name).toBe('Root Entry');
  const miniStream = root.size ? chain(root.start) : Buffer.alloc(0);
  const miniFat: number[] = [];
  if (buf.readUInt32LE(64) > 0) {
    const mf = chain(buf.readUInt32LE(60));
    for (let k = 0; k < mf.length / 4; k++) miniFat.push(mf.readUInt32LE(k * 4));
  }
  const out = new Map<string, Buffer>();
  // Walk the tree from the root's child (binary search tree by CFB order).
  const walk = (i: number): void => {
    if (i === 0xffffffff) return;
    const e = entries[i]!;
    walk(e.left);
    let data: Buffer;
    if (e.size < cutoff) {
      const parts: Buffer[] = [];
      for (let s = e.start; s !== 0xfffffffe && parts.length * mini < e.size; s = miniFat[s] as number) parts.push(miniStream.subarray(s * mini, (s + 1) * mini));
      data = Buffer.concat(parts).subarray(0, e.size);
    } else data = chain(e.start).subarray(0, e.size);
    out.set(e.name, data);
    walk(e.right);
  };
  walk(root.child);
  return out;
}

const attr = (xml: string, el: string, name: string): string => {
  const m = new RegExp(`<${el}\\b[^>]*\\b${name}="([^"]*)"`).exec(xml);
  if (!m) throw new Error(`${el}@${name} missing`);
  return m[1] as string;
};

function aesDec(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data), d.final()]);
}

/** Decrypts per MS-OFFCRYPTO; throws on a wrong password or a broken HMAC. */
function officeDecrypt(file: Buffer, password: string): Buffer {
  const s = readCfb(file);
  const info = s.get('EncryptionInfo')!;
  expect([info.readUInt16LE(0), info.readUInt16LE(2), info.readUInt32LE(4)]).toEqual([4, 4, 0x40]);
  const xml = info.subarray(8).toString('utf8');
  const b64 = (el: string, n: string): Buffer => Buffer.from(attr(xml, el, n), 'base64');
  const pwSalt = b64('p:encryptedKey', 'saltValue');
  expect(attr(xml, 'p:encryptedKey', 'spinCount')).toBe('100000');
  const h = passwordHash(password, pwSalt);
  const key = (block: string): Buffer => crypto.createHash('sha512').update(Buffer.concat([h, Buffer.from(block, 'hex')])).digest().subarray(0, 32);
  const verifier = aesDec(key('fea7d2763b4b9e79'), pwSalt, b64('p:encryptedKey', 'encryptedVerifierHashInput'));
  const verifierHash = aesDec(key('d7aa0f6d3061344e'), pwSalt, b64('p:encryptedKey', 'encryptedVerifierHashValue'));
  if (!crypto.createHash('sha512').update(verifier).digest().equals(verifierHash)) throw new Error('WRONG_PASSWORD');
  const secret = aesDec(key('146e0be7abacd0d6'), pwSalt, b64('p:encryptedKey', 'encryptedKeyValue'));
  const keySalt = b64('keyData', 'saltValue');
  const iv = (block: Buffer): Buffer => crypto.createHash('sha512').update(Buffer.concat([keySalt, block])).digest().subarray(0, 16);
  const pkg = s.get('EncryptedPackage')!;
  const hmacKey = aesDec(secret, iv(Buffer.from('5fb2ad010cb9e1f6', 'hex')), b64('dataIntegrity', 'encryptedHmacKey'));
  const hmac = aesDec(secret, iv(Buffer.from('a0677f02b22c8433', 'hex')), b64('dataIntegrity', 'encryptedHmacValue'));
  if (!crypto.createHmac('sha512', hmacKey).update(pkg).digest().equals(hmac)) throw new Error('HMAC');
  const size = Number(pkg.readBigUInt64LE(0));
  const parts: Buffer[] = [];
  for (let off = 8, n = 0; off < pkg.length; off += 4096, n++) {
    const idx = Buffer.alloc(4);
    idx.writeUInt32LE(n, 0);
    parts.push(aesDec(secret, iv(idx), pkg.subarray(off, off + 4096)));
  }
  return Buffer.concat(parts).subarray(0, size);
}

describe('Office file encryption', () => {
  it('compound file: small streams in the mini stream, large ones in sectors, any order of names', () => {
    const big = crypto.randomBytes(70_000);
    const streams = [
      { name: 'Zeta', data: crypto.randomBytes(100) },
      { name: 'EncryptedPackage', data: big },
      { name: 'Alpha', data: Buffer.alloc(0) },
      { name: 'EncryptionInfo', data: crypto.randomBytes(4095) },
    ];
    const read = readCfb(compoundFile(streams));
    for (const s of streams) expect(read.get(s.name)?.equals(s.data), s.name).toBe(true);
  });

  it('a workbook decrypts with the password only and is byte-identical', () => {
    const pkg = writeXlsx([sheet]);
    const enc = encryptOfficeFile(pkg, 'Zeugnis 2026!ü');
    expect(officeDecrypt(enc, 'Zeugnis 2026!ü').equals(pkg)).toBe(true);
    expect(() => officeDecrypt(enc, 'Zeugnis 2026!u')).toThrow('WRONG_PASSWORD');
    // A tampered package fails the integrity check
    const bad = Buffer.from(enc);
    bad[bad.length - 600] = (bad[bad.length - 600] as number) ^ 1;
    expect(() => officeDecrypt(bad, 'Zeugnis 2026!ü')).toThrow();
    // Larger than one 4096-byte segment
    const big = crypto.randomBytes(20_000);
    expect(officeDecrypt(encryptOfficeFile(big, 'abcdefgh'), 'abcdefgh').equals(big)).toBe(true);
  });
});

// ───────────── PDF standard security, revision 6 ─────────────

/** A small PDF as Chromium writes it: classic xref, direct /Length, strings in the Info dictionary. */
function samplePdf(indirectLength = false): Buffer {
  const content = Buffer.from('BT /F1 12 Tf 72 712 Td (M\\374ller \\(Jr\\)) Tj ET');
  const objs = [
    '<</Title (Notenblatt \\(Druck\\) \\\\ \\101\\nEnde) /Producer <536B6961> /Creator (Chromium)>>',
    '<</Type /Catalog /Pages 3 0 R>>',
    '<</Type /Pages /Kids [4 0 R] /Count 1>>',
    '<</Type /Page /Parent 3 0 R /MediaBox [0 0 595 842] /Contents 5 0 R /Annots [<</Type /Annot /Contents (Hinweis) /Rect [0 0 1 1]>>]>>',
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = parts[0]!.length;
  const offs: number[] = [];
  const push = (b: Buffer): void => {
    parts.push(b);
    pos += b.length;
  };
  objs.forEach((o, i) => {
    offs.push(pos);
    push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1'));
  });
  offs.push(pos);
  push(Buffer.from(`5 0 obj\n<</Length ${indirectLength ? '9 0 R' : content.length}>>\nstream\n`, 'latin1'));
  push(content);
  push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  const xref = pos;
  push(Buffer.from(`xref\n0 6\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size 6 /Root 2 0 R /Info 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

/** Opens a revision-6 file: user password check, file key from UE, Perms check (Algorithms 2.A, 11, 13). */
function pdfKey(pdf: Buffer, password: string): Buffer | null {
  const t = pdf.toString('latin1');
  const hex = (n: string): Buffer => Buffer.from((new RegExp(`/${n}<([0-9A-F]+)>`).exec(t) as RegExpExecArray)[1] as string, 'hex');
  const u = hex('U');
  const pw = passwordBytes(password);
  if (!hashR6(pw, u.subarray(32, 40), Buffer.alloc(0)).equals(u.subarray(0, 32))) return null;
  const key = aesDec(hashR6(pw, u.subarray(40, 48), Buffer.alloc(0)), Buffer.alloc(16), hex('UE'));
  const d = crypto.createDecipheriv('aes-256-ecb', key, null);
  d.setAutoPadding(false);
  const perms = Buffer.concat([d.update(hex('Perms')), d.final()]);
  expect(perms.subarray(9, 12).toString('latin1')).toBe('adb');
  expect(perms.readInt32LE(0)).toBe(-4);
  return key;
}

function decryptString(key: Buffer, hexText: string): Buffer {
  const b = Buffer.from(hexText, 'hex');
  const d = crypto.createDecipheriv('aes-256-cbc', key, b.subarray(0, 16));
  return Buffer.concat([d.update(b.subarray(16)), d.final()]);
}

describe('PDF encryption (AES-256, revision 6)', () => {
  it('Algorithm 2.B is deterministic, 32 bytes and depends on every input; password bytes per SASLprep', () => {
    const a = hashR6(Buffer.from('pw'), Buffer.from('12345678'), Buffer.alloc(0));
    expect(a).toHaveLength(32);
    expect(hashR6(Buffer.from('pw'), Buffer.from('12345678'), Buffer.alloc(0)).equals(a)).toBe(true);
    expect(hashR6(Buffer.from('pw'), Buffer.from('12345679'), Buffer.alloc(0)).equals(a)).toBe(false);
    expect(hashR6(Buffer.from('pw'), Buffer.from('12345678'), Buffer.alloc(48, 1)).equals(a)).toBe(false);
    expect(passwordBytes('x'.repeat(200))).toHaveLength(127);
    expect(passwordBytes('ﬁ')).toEqual(Buffer.from('fi'));
  });

  it('every string and stream is encrypted; the password opens it; the structure stays valid', () => {
    const src = samplePdf();
    const enc = encryptPdf(src, 'Geheim-123ü');
    const t = enc.toString('latin1');
    expect(t.startsWith('%PDF-1.7\n')).toBe(true);
    expect(t).toContain('/Filter/Standard/V 5/R 6/Length 256/CF<</StdCF<</AuthEvent/DocOpen/CFM/AESV3/Length 32>>>>/StmF/StdCF/StrF/StdCF');
    expect(t).toContain('/Extensions<</ADBE<</BaseVersion/1.7/ExtensionLevel 8>>>>');
    for (const plain of ['Chromium', 'Notenblatt', 'Hinweis', 'BT /F1', 'Skia']) expect(t).not.toContain(plain);
    expect(pdfKey(enc, 'falsch-123')).toBeNull();
    const key = pdfKey(enc, 'Geheim-123ü') as Buffer;
    // Info strings
    const info = /1 0 obj\s*<<\/Title <([0-9a-f]+)> \/Producer <([0-9a-f]+)> \/Creator <([0-9a-f]+)>>>/.exec(t) as RegExpExecArray;
    expect(decryptString(key, info[1] as string).toString('latin1')).toBe('Notenblatt (Druck) \\ A\nEnde');
    expect(decryptString(key, info[2] as string).toString('latin1')).toBe('Skia');
    expect(decryptString(key, info[3] as string).toString('latin1')).toBe('Chromium');
    // A string in a nested dictionary inside an array
    const annot = /\/Annots \[<<\/Type \/Annot \/Contents <([0-9a-f]+)>/.exec(t) as RegExpExecArray;
    expect(decryptString(key, annot[1] as string).toString('latin1')).toBe('Hinweis');
    // The content stream with its new length
    const m = /5 0 obj\s*<<\/Length (\d+)>>\s*stream\n/.exec(t) as RegExpExecArray;
    const start = m.index + m[0].length;
    const len = Number(m[1]);
    const stream = enc.subarray(start, start + len);
    expect(enc.subarray(start + len, start + len + 11).toString('latin1')).toBe('\nendstream\n');
    const d = crypto.createDecipheriv('aes-256-cbc', key, stream.subarray(0, 16));
    expect(Buffer.concat([d.update(stream.subarray(16)), d.final()]).toString('latin1')).toBe('BT /F1 12 Tf 72 712 Td (M\\374ller \\(Jr\\)) Tj ET');
    // The xref table points at every object; the trailer has /Encrypt and /ID
    const xref = Number((/startxref\n(\d+)\n%%EOF\n$/.exec(t) as RegExpExecArray)[1]);
    expect(t.slice(xref, xref + 4)).toBe('xref');
    const entries = t.slice(xref).split('\n').slice(2, 9);
    entries.slice(1).forEach((e, i) => {
      const off = Number(e.slice(0, 10));
      expect(t.slice(off, off + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    });
    expect(t).toMatch(/trailer\n<<\/Size 7\/Root 2 0 R\/Info 1 0 R\/Encrypt 6 0 R\/ID\[<[0-9A-F]{32}><[0-9A-F]{32}>\]>>/);
    // Two exports of the same file never share IVs or keys
    expect(encryptPdf(src, 'Geheim-123ü').equals(enc)).toBe(false);
  });

  it('refuses what it cannot encrypt correctly', () => {
    expect(() => encryptPdf(Buffer.from('kein PDF'), 'abcdefgh')).toThrow(PdfEncryptError);
    const src = samplePdf();
    const t = src.toString('latin1');
    // already encrypted / incremental update / xref stream / object streams / indirect length
    expect(() => encryptPdf(Buffer.from(t.replace('/Info 1 0 R>>', '/Info 1 0 R /Encrypt 9 0 R>>'), 'latin1'), 'abcdefgh')).toThrow('PDF_ALREADY_ENCRYPTED');
    expect(() => encryptPdf(Buffer.from(t.replace('/Info 1 0 R>>', '/Info 1 0 R /Prev 9>>'), 'latin1'), 'abcdefgh')).toThrow('PDF_INCREMENTAL');
    const xref = Number((/startxref\n(\d+)/.exec(t) as RegExpExecArray)[1]);
    expect(() => encryptPdf(Buffer.from(t.replace(`startxref\n${xref}`, `startxref\n${xref - 7}`), 'latin1'), 'abcdefgh')).toThrow(PdfEncryptError);
    expect(() => encryptPdf(Buffer.from(t.replace('/Type /Pages /Kids [4 0 R] /Count 1', '/Type /ObjStm /Kids [4 0 R] /Count1'), 'latin1'), 'abcdefgh')).toThrow('PDF_OBJECT_STREAMS');
    expect(() => encryptPdf(samplePdf(true), 'abcdefgh')).toThrow('PDF_INDIRECT_LENGTH');
    expect(() => encryptPdf(Buffer.from(t.replace(/startxref\n\d+\n%%EOF\n$/, ''), 'latin1'), 'abcdefgh')).toThrow('PDF_NO_STARTXREF');
  });
});
