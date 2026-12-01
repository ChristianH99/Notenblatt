/**
 * Password protection for the PDFs that Chromium's printToPDF produces: the standard security
 * handler of PDF 2.0 (revision 6, AES-256, ISO 32000-2 §7.6.4), with Node's crypto only.
 *
 * The file is rewritten object by object: every string and every stream is encrypted with the
 * file key (AES-256-CBC, random IV, PKCS#7 padding), stream lengths are updated, the catalog gets
 * the Adobe extension level for AES-256, and a new cross-reference table is written with the
 * /Encrypt dictionary and a file /ID in the trailer. The user password is needed to open the
 * file; the owner password is random, all permissions are granted (printing, copying …).
 *
 * Supported input: one revision with a classic xref table and no object or xref streams — what
 * Chromium writes. Anything else is refused (PdfEncryptError) rather than written incorrectly.
 */
import crypto from 'node:crypto';

export class PdfEncryptError extends Error {}

/** Algorithm 2.B (ISO 32000-2): the hash for revision 6. */
export function hashR6(password: Buffer, salt: Buffer, udata: Buffer): Buffer {
  let k = crypto.createHash('sha256').update(Buffer.concat([password, salt, udata])).digest();
  for (let round = 0; ; round++) {
    const k1 = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([password, k, udata])));
    const c = crypto.createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
    c.setAutoPadding(false);
    const e = Buffer.concat([c.update(k1), c.final()]);
    // The first 16 bytes of E as a big-endian number, mod 3 (= sum of the bytes mod 3).
    let mod = 0;
    for (let i = 0; i < 16; i++) mod = (mod + (e[i] as number)) % 3;
    k = crypto.createHash(mod === 0 ? 'sha256' : mod === 1 ? 'sha384' : 'sha512').update(e).digest();
    if (round >= 63 && (e[e.length - 1] as number) <= round + 1 - 32) break;
  }
  return k.subarray(0, 32);
}

/** Password bytes for revision 6: SASLprep (NFKC for the characters a teacher types), UTF-8, ≤ 127 bytes. */
export function passwordBytes(pw: string): Buffer {
  const b = Buffer.from(pw.normalize('NFKC'), 'utf8');
  return b.subarray(0, 127);
}

function aesNoPad(key: Buffer, data: Buffer, mode: 'aes-256-cbc' | 'aes-256-ecb'): Buffer {
  const c = mode === 'aes-256-ecb' ? crypto.createCipheriv(mode, key, null) : crypto.createCipheriv(mode, key, Buffer.alloc(16));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

/** A string or stream encrypted with the file key: random IV + AES-256-CBC with PKCS#7 padding. */
function encryptData(key: Buffer, data: Buffer): Buffer {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, c.update(data), c.final()]);
}

/** All permissions (bits 3–6 and 9–12 set, reserved bits 1). */
export const PERMISSIONS = -4;

export interface SecurityValues {
  fileKey: Buffer;
  o: Buffer;
  u: Buffer;
  oe: Buffer;
  ue: Buffer;
  perms: Buffer;
}

/** Algorithms 8, 9 and 10: U, UE, O, OE and Perms for a new file key. */
export function securityValues(userPassword: string, ownerPassword: string, fileKey = crypto.randomBytes(32)): SecurityValues {
  const up = passwordBytes(userPassword);
  const op = passwordBytes(ownerPassword);
  const uVal = crypto.randomBytes(8);
  const uKey = crypto.randomBytes(8);
  const u = Buffer.concat([hashR6(up, uVal, Buffer.alloc(0)), uVal, uKey]);
  const ue = aesNoPad(hashR6(up, uKey, Buffer.alloc(0)), fileKey, 'aes-256-cbc');
  const oVal = crypto.randomBytes(8);
  const oKey = crypto.randomBytes(8);
  const o = Buffer.concat([hashR6(op, oVal, u), oVal, oKey]);
  const oe = aesNoPad(hashR6(op, oKey, u), fileKey, 'aes-256-cbc');
  const p = Buffer.alloc(16);
  p.writeInt32LE(PERMISSIONS, 0);
  p.writeUInt32LE(0xffffffff, 4);
  p.write('Tadb', 8, 'latin1');
  crypto.randomBytes(4).copy(p, 12);
  const perms = aesNoPad(fileKey, p, 'aes-256-ecb');
  return { fileKey, o, u, oe, ue, perms };
}

// ───────────── parsing ─────────────

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

interface ParsedObject {
  num: number;
  gen: number;
  /** Object body with strings already encrypted (as hex strings), without the stream data. */
  body: Buffer;
  /** Encrypted stream data, if the object is a stream. */
  stream: Buffer | null;
  /** Position of the /Length value inside `body` (direct length only), to patch. */
  lengthAt: { start: number; end: number } | null;
  /** /Length given as an indirect reference: that object's number. */
  lengthRef: number | null;
  /** The object's dictionary has /Type /XRef or /Type /ObjStm. */
  unsupported: boolean;
}

/** Reads the classic xref table(s): object number → [offset, generation]. Refuses incremental updates and xref streams. */
function readXref(pdf: Buffer): { offsets: Map<number, [number, number]>; trailer: string } {
  const tail = pdf.subarray(Math.max(0, pdf.length - 2048)).toString('latin1');
  const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!m) throw new PdfEncryptError('PDF_NO_STARTXREF');
  const pos = Number(m[1]);
  const head = pdf.subarray(pos, pos + 4).toString('latin1');
  if (head !== 'xref') throw new PdfEncryptError('PDF_XREF_STREAM');
  const text = pdf.subarray(pos).toString('latin1');
  const offsets = new Map<number, [number, number]>();
  const lines = text.split(/\r\n|\r|\n/);
  let i = 1;
  while (i < lines.length) {
    const line = (lines[i] as string).trim();
    if (line.startsWith('trailer')) break;
    const sub = /^(\d+)\s+(\d+)$/.exec(line);
    if (!sub) throw new PdfEncryptError('PDF_XREF_INVALID');
    const first = Number(sub[1]);
    const count = Number(sub[2]);
    for (let k = 0; k < count; k++) {
      const e = /^(\d{10})\s+(\d{5})\s+([nf])/.exec((lines[i + 1 + k] as string).trim());
      if (!e) throw new PdfEncryptError('PDF_XREF_INVALID');
      if (e[3] === 'n') offsets.set(first + k, [Number(e[1]), Number(e[2])]);
    }
    i += 1 + count;
  }
  const t = text.indexOf('trailer');
  const trailer = text.slice(t, text.indexOf('startxref', t));
  if (/\/Prev\s/.test(trailer)) throw new PdfEncryptError('PDF_INCREMENTAL');
  if (/\/Encrypt\s/.test(trailer)) throw new PdfEncryptError('PDF_ALREADY_ENCRYPTED');
  return { offsets, trailer };
}

/** Decodes the bytes of a literal string between its parentheses (escapes per ISO 32000 §7.3.4.2). */
function decodeLiteral(raw: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as number;
    if (c !== 0x5c) {
      // An end-of-line inside a string is always a plain \n.
      if (c === 0x0d) {
        out.push(0x0a);
        if (raw[i + 1] === 0x0a) i++;
      } else out.push(c);
      continue;
    }
    const n = raw[++i];
    if (n === undefined) break;
    const simple: Record<number, number> = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
    if (simple[n] !== undefined) out.push(simple[n] as number);
    else if (n >= 0x30 && n <= 0x37) {
      let v = n - 0x30;
      for (let k = 0; k < 2 && (raw[i + 1] as number) >= 0x30 && (raw[i + 1] as number) <= 0x37; k++) v = v * 8 + ((raw[++i] as number) - 0x30);
      out.push(v & 0xff);
    } else if (n === 0x0d) {
      if (raw[i + 1] === 0x0a) i++;
    } else if (n !== 0x0a) out.push(n);
  }
  return Buffer.from(out);
}

function hexOf(b: Buffer): Buffer {
  return Buffer.from(`<${b.toString('hex')}>`, 'latin1');
}

/** Parses one indirect object at `offset` and encrypts its strings and stream. */
function parseObject(pdf: Buffer, offset: number, key: Buffer, num: number): ParsedObject {
  const hdr = /^(\d+)\s+(\d+)\s+obj/.exec(pdf.subarray(offset, offset + 40).toString('latin1'));
  if (!hdr || Number(hdr[1]) !== num) throw new PdfEncryptError('PDF_OBJECT_OFFSET');
  const gen = Number(hdr[2]);
  let i = offset + hdr[0].length;
  const out: Buffer[] = [];
  let outLen = 0;
  const push = (b: Buffer): void => {
    out.push(b);
    outLen += b.length;
  };
  let depth = 0;
  let lengthAt: ParsedObject['lengthAt'] = null;
  let lengthRef: number | null = null;
  let directLength: number | null = null;
  let expectLength = false;
  let typeNext = false;
  let unsupported = false;
  let stream: Buffer | null = null;
  const tokenEnd = (j: number): number => {
    while (j < pdf.length && !WS.has(pdf[j] as number) && !DELIM.has(pdf[j] as number)) j++;
    return j;
  };
  for (;;) {
    if (i >= pdf.length) throw new PdfEncryptError('PDF_UNTERMINATED_OBJECT');
    const c = pdf[i] as number;
    if (WS.has(c)) {
      push(pdf.subarray(i, i + 1));
      i++;
      continue;
    }
    if (c === 0x25) {
      // comment
      while (i < pdf.length && pdf[i] !== 0x0a && pdf[i] !== 0x0d) i++;
      continue;
    }
    if (c === 0x28) {
      let level = 1;
      let j = i + 1;
      for (; j < pdf.length && level > 0; j++) {
        const d = pdf[j] as number;
        if (d === 0x5c) j++;
        else if (d === 0x28) level++;
        else if (d === 0x29) level--;
      }
      push(hexOf(encryptData(key, decodeLiteral(pdf.subarray(i + 1, j - 1)))));
      i = j;
      expectLength = false;
      continue;
    }
    if (c === 0x3c && pdf[i + 1] === 0x3c) {
      depth++;
      push(pdf.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (c === 0x3e && pdf[i + 1] === 0x3e) {
      depth--;
      push(pdf.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (c === 0x3c) {
      const j = pdf.indexOf(0x3e, i);
      const hex = pdf.subarray(i + 1, j).toString('latin1').replace(/\s+/g, '');
      push(hexOf(encryptData(key, Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex'))));
      i = j + 1;
      expectLength = false;
      continue;
    }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) {
      push(pdf.subarray(i, i + 1));
      i++;
      continue;
    }
    if (c === 0x2f) {
      const j = tokenEnd(i + 1);
      const name = pdf.subarray(i, j).toString('latin1');
      push(pdf.subarray(i, j));
      if (typeNext && depth === 1 && (name === '/XRef' || name === '/ObjStm')) unsupported = true;
      typeNext = depth === 1 && name === '/Type';
      expectLength = depth === 1 && name === '/Length';
      i = j;
      continue;
    }
    // number or keyword
    const j = tokenEnd(i);
    const tok = pdf.subarray(i, j).toString('latin1');
    if (tok === 'endobj') break;
    if (tok === 'stream') {
      let s = j;
      if (pdf[s] === 0x0d) s++;
      if (pdf[s] === 0x0a) s++;
      if (lengthRef !== null) throw new PdfEncryptError('PDF_INDIRECT_LENGTH');
      if (directLength === null) throw new PdfEncryptError('PDF_STREAM_LENGTH');
      stream = encryptData(key, pdf.subarray(s, s + directLength));
      let e = s + directLength;
      while (WS.has(pdf[e] as number)) e++;
      if (pdf.subarray(e, e + 9).toString('latin1') !== 'endstream') throw new PdfEncryptError('PDF_STREAM_LENGTH');
      i = e + 9;
      continue;
    }
    if (expectLength && /^\d+$/.test(tok)) {
      // "/Length 123" or "/Length 12 0 R"
      const rest = /^\s+(\d+)\s+R/.exec(pdf.subarray(j, j + 20).toString('latin1'));
      if (rest) {
        lengthRef = Number(tok);
        push(pdf.subarray(i, j + rest[0].length));
        i = j + rest[0].length;
      } else {
        directLength = Number(tok);
        lengthAt = { start: outLen, end: outLen + tok.length };
        push(pdf.subarray(i, j));
        i = j;
      }
      expectLength = false;
      continue;
    }
    expectLength = false;
    typeNext = false;
    push(pdf.subarray(i, j));
    i = j;
  }
  return { num, gen, body: Buffer.concat(out), stream, lengthAt, lengthRef, unsupported };
}

/**
 * Returns the PDF encrypted with the user password (AES-256). The owner password is random:
 * nobody can change the (unrestricted) permissions.
 */
export function encryptPdf(pdf: Buffer, userPassword: string): Buffer {
  if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new PdfEncryptError('PDF_NOT_A_PDF');
  const { offsets, trailer } = readXref(pdf);
  const root = /\/Root\s+(\d+)\s+(\d+)\s+R/.exec(trailer);
  if (!root) throw new PdfEncryptError('PDF_NO_ROOT');
  const info = /\/Info\s+(\d+)\s+(\d+)\s+R/.exec(trailer);
  const sec = securityValues(userPassword, crypto.randomBytes(32).toString('hex'));
  const objs = [...offsets.entries()].sort((a, b) => a[0] - b[0]).map(([num, [off]]) => parseObject(pdf, off, sec.fileKey, num));
  if (objs.some((o) => o.unsupported)) throw new PdfEncryptError('PDF_OBJECT_STREAMS');
  const rootNum = Number(root[1]);
  const encNum = Math.max(...objs.map((o) => o.num)) + 1;

  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = (parts[0] as Buffer).length;
  const xref = new Map<number, [number, number]>();
  const write = (b: Buffer): void => {
    parts.push(b);
    pos += b.length;
  };
  for (const o of objs) {
    let body = o.body;
    if (o.stream && o.lengthAt) {
      body = Buffer.concat([body.subarray(0, o.lengthAt.start), Buffer.from(String(o.stream.length), 'latin1'), body.subarray(o.lengthAt.end)]);
    }
    if (o.num === rootNum) {
      // AES-256 needs PDF 1.7 extension level 3 or later (Adobe), or PDF 2.0.
      const at = body.indexOf('<<');
      if (at < 0) throw new PdfEncryptError('PDF_ROOT_NOT_A_DICT');
      body = Buffer.concat([body.subarray(0, at + 2), Buffer.from('/Extensions<</ADBE<</BaseVersion/1.7/ExtensionLevel 8>>>>', 'latin1'), body.subarray(at + 2)]);
    }
    xref.set(o.num, [pos, o.gen]);
    write(Buffer.from(`${o.num} ${o.gen} obj`, 'latin1'));
    write(body);
    if (o.stream) {
      write(Buffer.from('stream\n', 'latin1'));
      write(o.stream);
      write(Buffer.from('\nendstream\n', 'latin1'));
    }
    write(Buffer.from('endobj\n', 'latin1'));
  }
  const hex = (b: Buffer): string => `<${b.toString('hex').toUpperCase()}>`;
  xref.set(encNum, [pos, 0]);
  write(
    Buffer.from(
      `${encNum} 0 obj\n<</Filter/Standard/V 5/R 6/Length 256/CF<</StdCF<</AuthEvent/DocOpen/CFM/AESV3/Length 32>>>>/StmF/StdCF/StrF/StdCF` +
        `/O${hex(sec.o)}/U${hex(sec.u)}/OE${hex(sec.oe)}/UE${hex(sec.ue)}/P ${PERMISSIONS}/Perms${hex(sec.perms)}/EncryptMetadata true>>\nendobj\n`,
      'latin1',
    ),
  );
  const size = encNum + 1;
  const xrefPos = pos;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n++) {
    const e = xref.get(n);
    table += e ? `${String(e[0]).padStart(10, '0')} ${String(e[1]).padStart(5, '0')} n \n` : '0000000000 00000 f \n';
  }
  const id = crypto.randomBytes(16).toString('hex').toUpperCase();
  write(
    Buffer.from(
      `${table}trailer\n<</Size ${size}/Root ${root[1]} ${root[2]} R${info ? `/Info ${info[1]} ${info[2]} R` : ''}/Encrypt ${encNum} 0 R/ID[<${id}><${id}>]>>\nstartxref\n${xrefPos}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(parts);
}
