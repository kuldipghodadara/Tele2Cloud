'use strict';
// Optional streaming AES-256-CTR encryption for files stored on Telegram.
// Each file part gets a random 16-byte nonce stored in the index node metadata.
const crypto = require('crypto');

const ALGO = 'aes-256-ctr';

/** Derive a 32-byte key from a user passphrase and salt using scrypt. */
function deriveKey(passphrase, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const key = crypto.scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 });
  return { key, saltHex: salt.toString('hex') };
}

/** Compute an IV for AES-256-CTR at a specific byte offset (for instant HTTP Range seeking). */
function ivAtOffset(nonceHex, byteOffset) {
  const iv = Buffer.from(nonceHex, 'hex');
  if (iv.length !== 16) throw new Error('Invalid encryption nonce');
  const blockOffset = BigInt(Math.floor(byteOffset / 16));
  // Increment 128-bit big-endian counter
  let carry = blockOffset;
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(iv[i]) + (carry & 0xffn);
    iv[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return iv;
}

/** Create a fresh random 16-byte nonce and return its hex string. */
function newNonce() {
  return crypto.randomBytes(16).toString('hex');
}

/** XOR-apply AES-256-CTR keystream to a buffer starting at byteOffset (works for both encrypt & decrypt). */
function applyCTR(key, nonceHex, byteOffset, buf) {
  if (!key || !nonceHex || !buf || !buf.length) return buf;
  const skip = byteOffset % 16;
  const cipher = crypto.createCipheriv(ALGO, key, ivAtOffset(nonceHex, byteOffset));
  if (skip === 0) return cipher.update(buf);
  const pad = Buffer.alloc(skip);
  const out = cipher.update(Buffer.concat([pad, buf]));
  return out.subarray(skip);
}

/** Hash a key verifier so we can check if a passphrase matches without storing the raw key. */
function keyVerifier(key) {
  return crypto.createHash('sha256').update('telegram-drive-verify:').update(key).digest('hex');
}

module.exports = { deriveKey, newNonce, applyCTR, keyVerifier };
