/**
 * Generic "encrypt named fields of a dict record" envelope crypto.
 *
 * Mirror of Python `flops_agent/crypto/field_crypto.py`.
 */
import { aes_gcm_decrypt, aes_gcm_encrypt } from "./aes.js";

export type FieldPair = readonly [plain_key: string, ciphertext_key: string];

export const DEFAULT_NULL_LIKE_CT_MAX_LEN = 60;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array);
}

function _encrypt_one_field(value: unknown, key: Uint8Array): string {
  const payload = Buffer.from(JSON.stringify(value ?? null), "utf8");
  const blob = aes_gcm_encrypt(payload, key);
  return blob.toString("base64");
}

function _decrypt_one_field(blob_b64: unknown, key: Uint8Array): unknown {
  if (typeof blob_b64 !== "string") {
    throw new TypeError("ciphertext must be base64 string");
  }
  const blob = Buffer.from(blob_b64, "base64");
  const plaintext = aes_gcm_decrypt(blob, key);
  return JSON.parse(plaintext.toString("utf8"));
}

/**
 * Return a new dict with the protected fields in `fields` moved to
 * their ciphertext counterpart.
 */
export function encrypt_fields_for_storage(
  record: Record<string, unknown>,
  key: Uint8Array | null | undefined,
  fields: ReadonlyArray<FieldPair>,
): Record<string, unknown> {
  if (!isPlainRecord(record)) {
    return record;
  }
  const out: Record<string, unknown> = { ...record };
  for (const [plain_key, ct_key] of fields) {
    const plain_in = Object.prototype.hasOwnProperty.call(out, plain_key);
    const ct_in = Object.prototype.hasOwnProperty.call(out, ct_key);
    if (ct_in && plain_in) {
      delete out[plain_key];
    } else if (ct_in && !plain_in) {
      continue;
    } else if (!plain_in) {
      continue;
    } else {
      if (key == null) {
        continue;
      }
      const value = out[plain_key];
      delete out[plain_key];
      out[ct_key] = _encrypt_one_field(value, key);
    }
  }
  return out;
}

function _looks_like_null_encrypt(ct: unknown, max_len: number): boolean {
  return typeof ct === "string" && ct.length <= max_len;
}

function _isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (isPlainRecord(value)) {
    return Object.keys(value).length === 0;
  }
  return false;
}

export interface MergePreexistingOptions {
  null_like_ct_max_len?: number;
}

/**
 * Defensive ratchet: never let a previously stored substantial
 * ciphertext be overwritten and lost.
 */
export function merge_preexisting_ciphertext(
  stored: Record<string, unknown>,
  existing: Record<string, unknown>,
  fields: ReadonlyArray<FieldPair>,
  options?: MergePreexistingOptions,
): Record<string, unknown> {
  if (!isPlainRecord(stored) || !isPlainRecord(existing)) {
    return stored;
  }
  const null_like_ct_max_len = options?.null_like_ct_max_len ?? DEFAULT_NULL_LIKE_CT_MAX_LEN;
  const out: Record<string, unknown> = { ...stored };
  for (const [plain_key, ct_key] of fields) {
    const old_ct = existing[ct_key];
    if (!old_ct) {
      continue;
    }
    const plain_val = out[plain_key];
    const plain_has_value =
      plain_val !== null &&
      plain_val !== undefined &&
      plain_val !== "" &&
      !_isEmptyContainer(plain_val);
    if (plain_has_value) {
      continue;
    }
    const new_ct = out[ct_key];
    if (new_ct) {
      if (
        _looks_like_null_encrypt(new_ct, null_like_ct_max_len) &&
        !_looks_like_null_encrypt(old_ct, null_like_ct_max_len)
      ) {
        out[ct_key] = old_ct;
        delete out[plain_key];
      }
      continue;
    }
    out[ct_key] = old_ct;
    delete out[plain_key];
  }
  return out;
}

/**
 * Decrypt ciphertext fields back onto their plaintext field names. A
 * single field's failure produces a sentinel value and doesn't affect the others.
 */
export function decrypt_fields_for_use(
  record: Record<string, unknown>,
  key: Uint8Array,
  fields: ReadonlyArray<FieldPair>,
): Record<string, unknown> {
  if (!isPlainRecord(record)) {
    return record;
  }
  const out: Record<string, unknown> = { ...record };
  for (const [plain_key, ct_key] of fields) {
    if (!Object.prototype.hasOwnProperty.call(out, ct_key)) {
      continue;
    }
    const blob_b64 = out[ct_key];
    delete out[ct_key];
    try {
      out[plain_key] = _decrypt_one_field(blob_b64, key);
    } catch (e) {
      const errName = e instanceof Error ? e.constructor.name || e.name : typeof e;
      out[plain_key] = `[encrypted ${plain_key} — decrypt failed: ${errName}]`;
    }
  }
  return out;
}
