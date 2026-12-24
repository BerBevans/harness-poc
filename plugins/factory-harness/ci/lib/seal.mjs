// Encrypts an agent run's transcript so it can pass between two jobs as a workflow artifact, which
// anyone can download from a public repo. Each file gets a fresh AES-256-GCM key, wrapped with an RSA
// public key (OAEP, SHA-256). The agent's job has only the public key, so it can't open what it made.
// A sealed file is one line of JSON (v, key, wrapped, iv, tag), then the ciphertext. The object key is
// readable, and authenticated: changing it makes the file fail to open.

import crypto from 'node:crypto';

const VERSION = 1;
const MIN_BITS = 3072;
const HEADER_LIMIT = 4096;
const oaep = key => ({ key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' });

/** Reads a PEM key. The error never repeats what was given, which could be a private key. */
function readKey(create, pem, name) {
  let key;
  try { key = create(pem); } catch { throw new Error(`${name} isn't a PEM key`); }
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < MIN_BITS) {
    throw new Error(`${name} must be an RSA key of at least ${MIN_BITS} bits`);
  }
  return key;
}

export function seal({ data, objectKey, publicKey }) {
  // createPublicKey also takes a private key and derives the public half, so a mix-up would go unnoticed.
  if (/PRIVATE KEY/.test(publicKey)) throw new Error('the transcript public key is a private key, and this log may show it: replace the pair now');
  const wrapWith = readKey(crypto.createPublicKey, publicKey, 'the transcript public key');
  const contentKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', contentKey, iv);
  cipher.setAAD(Buffer.from(objectKey));
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const header = {
    v: VERSION, key: objectKey, wrapped: crypto.publicEncrypt(oaep(wrapWith), contentKey).toString('base64'),
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
  };
  return Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), encrypted]);
}

/** Opens a sealed file. Returns { objectKey, data }. Throws if any of it was changed. */
export function unseal({ sealed, privateKey }) {
  const unwrapWith = readKey(crypto.createPrivateKey, privateKey, 'the transcript private key');
  const end = sealed.subarray(0, HEADER_LIMIT).indexOf(10);
  try {
    const header = JSON.parse(sealed.subarray(0, end).toString('utf8'));
    if (header.v !== VERSION || typeof header.key !== 'string') throw new Error('version');
    const contentKey = crypto.privateDecrypt(oaep(unwrapWith), Buffer.from(header.wrapped, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', contentKey, Buffer.from(header.iv, 'base64'), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(header.key));
    decipher.setAuthTag(Buffer.from(header.tag, 'base64'));
    return { objectKey: header.key, data: Buffer.concat([decipher.update(sealed.subarray(end + 1)), decipher.final()]) };
  } catch {
    throw new Error('the sealed transcript doesn\'t open with this private key, or it was changed');
  }
}
