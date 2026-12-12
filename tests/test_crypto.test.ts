import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AesGcmError,
  DEFAULT_NULL_LIKE_CT_MAX_LEN,
  KEY_LEN,
  NONCE_LEN,
  TransportError,
  aes_gcm_decrypt,
  aes_gcm_encrypt,
  decrypt_fields_for_use,
  decrypt_with_transport_priv,
  encrypt_fields_for_storage,
  encrypt_with_transport_pub,
  merge_preexisting_ciphertext,
  public_key_pem,
  transport_key_from_pem,
} from "../src/flops_agent/crypto/index.js";

function makeRsaPem(modulusLength: number): Buffer {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength });
  return Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }) as string, "utf8");
}

describe("crypto.aes", () => {
  it("encrypts and decrypts with fresh random nonces and optional AAD", () => {
    const key = crypto.randomBytes(KEY_LEN);
    const pt = Buffer.from("secret payload 中文", "utf8");
    const aad = Buffer.from("session:123", "utf8");

    const blob1 = aes_gcm_encrypt(pt, key, { aad });
    const blob2 = aes_gcm_encrypt(pt, key, { aad });
    expect(blob1.subarray(0, NONCE_LEN).equals(blob2.subarray(0, NONCE_LEN))).toBe(false);
    expect(aes_gcm_decrypt(blob1, key, { aad }).equals(pt)).toBe(true);
    expect(() => aes_gcm_decrypt(blob1, key)).toThrow(AesGcmError);
  });

  it("enforces runtime input validation", () => {
    const key = crypto.randomBytes(KEY_LEN);
    expect(() => aes_gcm_encrypt("not-bytes" as unknown as Uint8Array, key)).toThrow(AesGcmError);
    expect(() => aes_gcm_encrypt(Buffer.from("x"), Buffer.alloc(16))).toThrow(AesGcmError);
    expect(() => aes_gcm_decrypt(Buffer.alloc(10), key)).toThrow(/too short/);
    expect(() => aes_gcm_decrypt("not-bytes" as unknown as Uint8Array, key)).toThrow(AesGcmError);
  });
});

describe("crypto.transport", () => {
  const validPem = makeRsaPem(2048);

  it("rejects non-RSA, small RSA, invalid PEM, and non-bytes inputs", () => {
    const { privateKey: ecKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecPem = Buffer.from(ecKey.export({ type: "pkcs8", format: "pem" }) as string, "utf8");
    expect(() => transport_key_from_pem(ecPem)).toThrow(/RSA/);
    expect(() => transport_key_from_pem(makeRsaPem(1024))).toThrow(/too small/);
    expect(() => transport_key_from_pem(Buffer.from("not a PEM"))).toThrow(/invalid transport PEM/);
    expect(() => transport_key_from_pem("string-pem" as unknown as Uint8Array)).toThrow(TransportError);
  });

  it("wraps and unwraps independently without global key state", () => {
    const left = transport_key_from_pem(validPem);
    const right = transport_key_from_pem(makeRsaPem(2048));
    expect(public_key_pem(left)).toContain("BEGIN PUBLIC KEY");
    expect(public_key_pem(left)).not.toBe(public_key_pem(right));

    const pt = Buffer.from("a wrapped conversation key");
    const ctLeft = encrypt_with_transport_pub(left, pt);
    expect(decrypt_with_transport_priv(left, ctLeft).equals(pt)).toBe(true);
    expect(() => decrypt_with_transport_priv(right, ctLeft)).toThrow(TransportError);
  });
});

describe("crypto.field_crypto", () => {
  it("encrypts, decrypts, handles missing key, and isolates corrupt field failures", () => {
    const key = crypto.randomBytes(KEY_LEN);
    const fields = [
      ["content", "content_ct"],
      ["reasoning", "reasoning_ct"],
    ] as const;

    const record = { id: "m1", content: "hello world", reasoning: "step 1" };
    // No key -> keeps plaintext unchanged
    expect(encrypt_fields_for_storage(record, null, fields)).toEqual(record);

    const enc = encrypt_fields_for_storage(record, key, fields);
    expect(enc["content"]).toBeUndefined();
    expect(typeof enc["content_ct"]).toBe("string");
    expect(typeof enc["reasoning_ct"]).toBe("string");

    // Roundtrip decrypt
    const dec = decrypt_fields_for_use(enc, key, fields);
    expect(dec["content"]).toBe("hello world");
    expect(dec["reasoning"]).toBe("step 1");

    // Corrupt one field without breaking the other
    const broken = { ...enc, content_ct: "corrupted!!!" };
    const partial = decrypt_fields_for_use(broken, key, fields);
    expect(String(partial["content"])).toContain("decrypt failed:");
    expect(partial["reasoning"]).toBe("step 1");
  });

  it("ratchets preexisting substantial ciphertext against null-encrypt overwrites", () => {
    const key = crypto.randomBytes(KEY_LEN);
    const fields = [["content", "content_ct"]] as const;

    const existing = encrypt_fields_for_storage({ content: "A".repeat(200) }, key, fields);
    const nullEncrypted = encrypt_fields_for_storage({ content: null }, key, fields);
    expect(String(nullEncrypted["content_ct"]).length).toBeLessThanOrEqual(DEFAULT_NULL_LIKE_CT_MAX_LEN);

    const merged = merge_preexisting_ciphertext(nullEncrypted, existing, fields);
    expect(merged["content_ct"]).toBe(existing["content_ct"]);

    // Fresh non-empty plaintext passes the ratchet
    const updated = merge_preexisting_ciphertext({ content: "fresh content" }, existing, fields);
    expect(updated["content"]).toBe("fresh content");
  });
});
