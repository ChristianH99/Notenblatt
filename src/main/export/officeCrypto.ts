/**
 * Password-protected Office files ("Mit Kennwort verschlüsseln" in Excel): ECMA-376 Agile
 * Encryption (MS-OFFCRYPTO §2.3.4.10–15) with AES-256-CBC and SHA-512, 100 000 spins, inside a
 * Compound File Binary container (MS-CFB, version 3) with the streams EncryptionInfo and
 * EncryptedPackage. Node's crypto only.
 */
import crypto from 'node:crypto';

const SPIN_COUNT = 100_000;
const BLOCK_VERIFIER_INPUT = Buffer.from('fea7d2763b4b9e79', 'hex');
const BLOCK_VERIFIER_VALUE = Buffer.from('d7aa0f6d3061344e', 'hex');
const BLOCK_KEY = Buffer.from('146e0be7abacd0d6', 'hex');
const BLOCK_HMAC_KEY = Buffer.from('5fb2ad010cb9e1f6', 'hex');
const BLOCK_HMAC_VALUE = Buffer.from('a0677f02b22c8433', 'hex');
const SEGMENT = 4096;

const sha512 = (...parts: Buffer[]): Buffer => crypto.createHash('sha512').update(Buffer.concat(parts)).digest();

function aesCbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

/** Pads with zeros to a multiple of the block size (as Office does). */
function pad16(b: Buffer): Buffer {
  return b.length % 16 === 0 ? b : Buffer.concat([b, Buffer.alloc(16 - (b.length % 16))]);
}

/** Password hash after the spins (§2.3.4.11). */
export function passwordHash(password: string, salt: Buffer, spins = SPIN_COUNT): Buffer {
  let h = sha512(salt, Buffer.from(password, 'utf16le'));
  const it = Buffer.alloc(4);
  for (let i = 0; i < spins; i++) {
    it.writeUInt32LE(i, 0);
    h = sha512(it, h);
  }
  return h;
}

/** Key for one purpose (block key), 256 bits. */
function derive(hash: Buffer, blockKey: Buffer): Buffer {
  return sha512(hash, blockKey).subarray(0, 32);
}

/** IV for a data segment or the integrity values: SHA-512(keySalt + block) cut to 16 bytes. */
function ivFor(keySalt: Buffer, block: Buffer): Buffer {
  return sha512(keySalt, block).subarray(0, 16);
}

/** EncryptionInfo and EncryptedPackage streams for an OOXML package. */
export function agileEncrypt(pkg: Buffer, password: string): { info: Buffer; encryptedPackage: Buffer } {
  const keySalt = crypto.randomBytes(16);
  const pwSalt = crypto.randomBytes(16);
  const secretKey = crypto.randomBytes(32);

  // EncryptedPackage: 8-byte size, then the package in 4096-byte segments, each with its own IV.
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(pkg.length), 0);
  const segments: Buffer[] = [size];
  for (let i = 0, n = 0; i < pkg.length; i += SEGMENT, n++) {
    const idx = Buffer.alloc(4);
    idx.writeUInt32LE(n, 0);
    segments.push(aesCbc(secretKey, ivFor(keySalt, idx), pad16(pkg.subarray(i, i + SEGMENT))));
  }
  const encryptedPackage = Buffer.concat(segments);

  // Data integrity: HMAC-SHA512 of the whole EncryptedPackage stream with a random key.
  const hmacKey = crypto.randomBytes(64);
  const hmac = crypto.createHmac('sha512', hmacKey).update(encryptedPackage).digest();
  const encryptedHmacKey = aesCbc(secretKey, ivFor(keySalt, BLOCK_HMAC_KEY), hmacKey);
  const encryptedHmacValue = aesCbc(secretKey, ivFor(keySalt, BLOCK_HMAC_VALUE), hmac);

  // Password key encryptor: verifier and the encrypted secret key.
  const h = passwordHash(password, pwSalt);
  const verifier = crypto.randomBytes(16);
  const encVerifierInput = aesCbc(derive(h, BLOCK_VERIFIER_INPUT), pwSalt, verifier);
  const encVerifierValue = aesCbc(derive(h, BLOCK_VERIFIER_VALUE), pwSalt, sha512(verifier));
  const encKeyValue = aesCbc(derive(h, BLOCK_KEY), pwSalt, secretKey);

  const b64 = (b: Buffer): string => b.toString('base64');
  const params = 'blockSize="16" keyBits="256" hashSize="64" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" hashAlgorithm="SHA512"';
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
    '<encryption xmlns="http://schemas.microsoft.com/office/2006/encryption" xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password" xmlns:c="http://schemas.microsoft.com/office/2006/keyEncryptor/certificate">' +
    `<keyData saltSize="16" ${params} saltValue="${b64(keySalt)}"/>` +
    `<dataIntegrity encryptedHmacKey="${b64(encryptedHmacKey)}" encryptedHmacValue="${b64(encryptedHmacValue)}"/>` +
    '<keyEncryptors><keyEncryptor uri="http://schemas.microsoft.com/office/2006/keyEncryptor/password">' +
    `<p:encryptedKey spinCount="${SPIN_COUNT}" saltSize="16" ${params} saltValue="${b64(pwSalt)}" encryptedVerifierHashInput="${b64(encVerifierInput)}" encryptedVerifierHashValue="${b64(encVerifierValue)}" encryptedKeyValue="${b64(encKeyValue)}"/>` +
    '</keyEncryptor></keyEncryptors></encryption>';
  // Version 4.4, flags 0x40 (agile), then the XML.
  const head = Buffer.alloc(8);
  head.writeUInt16LE(4, 0);
  head.writeUInt16LE(4, 2);
  head.writeUInt32LE(0x40, 4);
  return { info: Buffer.concat([head, Buffer.from(xml, 'utf8')]), encryptedPackage };
}

// ───────────── Compound File Binary (version 3) ─────────────

const SECTOR = 512;
const MINI = 64;
const CUTOFF = 4096;
const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

/** CFB ordering of directory names: shorter first, then by upper-case UTF-16 code units. */
export function cfbCompare(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  const x = a.toUpperCase();
  const y = b.toUpperCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * A compound file with the given streams in its root storage. Streams below 4096 bytes live in
 * the mini stream (64-byte sectors), larger ones in regular 512-byte sectors.
 */
export function compoundFile(streams: { name: string; data: Buffer }[]): Buffer {
  const sorted = [...streams].sort((a, b) => cfbCompare(a.name, b.name));
  const small = sorted.filter((s) => s.data.length < CUTOFF);
  const large = sorted.filter((s) => s.data.length >= CUTOFF);

  // Mini stream and its allocation table.
  const miniFat: number[] = [];
  const miniStart = new Map<string, number>();
  const miniParts: Buffer[] = [];
  for (const s of small) {
    const n = Math.max(1, Math.ceil(s.data.length / MINI));
    miniStart.set(s.name, s.data.length === 0 ? ENDOFCHAIN : miniFat.length);
    if (s.data.length === 0) continue;
    for (let i = 0; i < n; i++) miniFat.push(i === n - 1 ? ENDOFCHAIN : miniFat.length + 1);
    miniParts.push(s.data, Buffer.alloc(n * MINI - s.data.length));
  }
  const miniStream = Buffer.concat(miniParts);
  const sectors = (bytes: number): number => Math.ceil(bytes / SECTOR);
  const miniFatSectors = sectors(miniFat.length * 4);
  const dirEntries = 1 + sorted.length;
  const dirSectors = sectors(dirEntries * 128);
  const miniStreamSectors = sectors(miniStream.length);
  const largeSectors = large.map((s) => sectors(s.data.length));
  const dataSectors = miniFatSectors + dirSectors + miniStreamSectors + largeSectors.reduce((a, b) => a + b, 0);
  let fatSectors = 1;
  while (fatSectors * (SECTOR / 4) < fatSectors + dataSectors) fatSectors++;
  if (fatSectors > 109) throw new Error('CFB_TOO_LARGE');

  // Layout: FAT | MiniFAT | directory | mini stream | large streams.
  const fat = new Array<number>(fatSectors * (SECTOR / 4)).fill(FREESECT);
  let next = 0;
  const chain = (count: number): number => {
    if (count === 0) return ENDOFCHAIN;
    const start = next;
    for (let i = 0; i < count; i++) fat[next + i] = i === count - 1 ? ENDOFCHAIN : next + i + 1;
    next += count;
    return start;
  };
  for (let i = 0; i < fatSectors; i++) fat[next++] = FATSECT;
  const miniFatStart = chain(miniFatSectors);
  const dirStart = chain(dirSectors);
  const miniStreamStart = chain(miniStreamSectors);
  const largeStart = largeSectors.map((n) => chain(n));

  // Directory: root, then the streams as a chain of right siblings in CFB order (all black).
  const dir = Buffer.alloc(dirSectors * SECTOR);
  const entry = (i: number, name: string, type: number, right: number, child: number, start: number, size: number): void => {
    const o = i * 128;
    const nb = Buffer.from(`${name}\0`, 'utf16le');
    nb.copy(dir, o);
    dir.writeUInt16LE(nb.length, o + 64);
    dir.writeUInt8(type, o + 66);
    dir.writeUInt8(1, o + 67); // black
    dir.writeUInt32LE(NOSTREAM, o + 68); // left
    dir.writeUInt32LE(right, o + 72);
    dir.writeUInt32LE(child, o + 76);
    dir.writeUInt32LE(start, o + 116);
    dir.writeUInt32LE(size, o + 120);
  };
  entry(0, 'Root Entry', 5, NOSTREAM, sorted.length ? 1 : NOSTREAM, miniStream.length ? miniStreamStart : ENDOFCHAIN, miniStream.length);
  sorted.forEach((s, i) => {
    const start = s.data.length < CUTOFF ? (miniStart.get(s.name) as number) : (largeStart[large.indexOf(s)] as number);
    entry(i + 1, s.name, 2, i + 1 < sorted.length ? i + 2 : NOSTREAM, NOSTREAM, start, s.data.length);
  });
  for (let i = dirEntries; i < dirSectors * 4; i++) {
    const o = i * 128;
    dir.writeUInt32LE(NOSTREAM, o + 68);
    dir.writeUInt32LE(NOSTREAM, o + 72);
    dir.writeUInt32LE(NOSTREAM, o + 76);
  }

  const header = Buffer.alloc(SECTOR);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(header, 0);
  header.writeUInt16LE(0x003e, 24); // minor version
  header.writeUInt16LE(0x0003, 26); // major version 3
  header.writeUInt16LE(0xfffe, 28); // byte order
  header.writeUInt16LE(9, 30); // sector shift (512)
  header.writeUInt16LE(6, 32); // mini sector shift (64)
  header.writeUInt32LE(0, 40); // directory sectors (0 in version 3)
  header.writeUInt32LE(fatSectors, 44);
  header.writeUInt32LE(dirStart, 48);
  header.writeUInt32LE(0, 52); // transaction signature
  header.writeUInt32LE(CUTOFF, 56);
  header.writeUInt32LE(miniFatSectors ? miniFatStart : ENDOFCHAIN, 60);
  header.writeUInt32LE(miniFatSectors, 64);
  header.writeUInt32LE(ENDOFCHAIN, 68); // first DIFAT sector
  header.writeUInt32LE(0, 72); // DIFAT sectors
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i < fatSectors ? i : FREESECT, 76 + i * 4);

  const fatBuf = Buffer.alloc(fatSectors * SECTOR);
  fat.forEach((v, i) => fatBuf.writeUInt32LE(v, i * 4));
  const miniFatBuf = Buffer.alloc(miniFatSectors * SECTOR, 0xff);
  miniFat.forEach((v, i) => miniFatBuf.writeUInt32LE(v, i * 4));
  const padTo = (b: Buffer, n: number): Buffer => Buffer.concat([b, Buffer.alloc(n * SECTOR - b.length)]);
  return Buffer.concat([
    header,
    fatBuf,
    miniFatBuf,
    dir,
    padTo(miniStream, miniStreamSectors),
    ...large.map((s, i) => padTo(s.data, largeSectors[i] as number)),
  ]);
}

/** An encrypted Office file (e.g. .xlsx) that Excel opens after asking for the password. */
export function encryptOfficeFile(pkg: Buffer, password: string): Buffer {
  const { info, encryptedPackage } = agileEncrypt(pkg, password);
  return compoundFile([
    { name: 'EncryptionInfo', data: info },
    { name: 'EncryptedPackage', data: encryptedPackage },
  ]);
}
