/**
 * AES-256-GCM helpers.
 *
 * Keys are 32 bytes and every call uses a fresh 12-byte nonce. The output is
 * `nonce || ciphertext || tag`. If AAD is used, callers must supply identical
 * bytes for encryption and decryption.
 */
import crypto from "node:crypto";

export const NONCE_LEN = 12;
export const KEY_LEN = 32;
const TAG_LEN = 16;

export class AesGcmError extends Error {
  override readonly name = "AesGcmError";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function _isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function _check_key(key: unknown): asserts key is Uint8Array {
  if (!_isBytes(key)) {
    throw new AesGcmError("key must be bytes");
  }
  if (key.byteLength !== KEY_LEN) {
    throw new AesGcmError(`key must be ${KEY_LEN} bytes (got ${key.byteLength})`);
  }
}

export interface AesGcmOptions {
  aad?: Uint8Array | null;
}

/** Return `nonce || ciphertext_with_tag` using a fresh nonce. */
export function aes_gcm_encrypt(
  plaintext: Uint8Array,
  key: Uint8Array,
  options?: AesGcmOptions,
): Buffer {
  if (!_isBytes(plaintext)) {
    throw new AesGcmError("plaintext must be bytes");
  }
  _check_key(key);
  const aad = options?.aad ?? null;
  if (aad !== null && !_isBytes(aad)) {
    throw new AesGcmError("aad must be bytes");
  }
  const nonce = crypto.randomBytes(NONCE_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  if (aad !== null) {
    cipher.setAAD(aad);
  }
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]);
}

/** Decrypt an `aes_gcm_encrypt` blob or raise `AesGcmError`. */
export function aes_gcm_decrypt(
  blob: Uint8Array,
  key: Uint8Array,
  options?: AesGcmOptions,
): Buffer {
  if (!_isBytes(blob)) {
    throw new AesGcmError("blob must be bytes");
  }
  if (blob.byteLength < NONCE_LEN + TAG_LEN) {
    throw new AesGcmError("blob too short");
  }
  _check_key(key);
  const aad = options?.aad ?? null;
  if (aad !== null && !_isBytes(aad)) {
    throw new AesGcmError("aad must be bytes");
  }
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  const nonce = buf.subarray(0, NONCE_LEN);
  const ctWithTag = buf.subarray(NONCE_LEN);
  const ct = ctWithTag.subarray(0, ctWithTag.length - TAG_LEN);
  const tag = ctWithTag.subarray(ctWithTag.length - TAG_LEN);

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  if (aad !== null) {
    decipher.setAAD(aad);
  }
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch (err) {
    throw new AesGcmError("AES-GCM auth tag verification failed", { cause: err });
  }
}
