/**
 * flops_agent.crypto — generic cryptographic primitives.
 */
export { AesGcmError, NONCE_LEN, KEY_LEN, aes_gcm_encrypt, aes_gcm_decrypt } from "./aes.js";
export type { AesGcmOptions } from "./aes.js";
export {
  TransportError,
  TransportKey,
  decrypt_with_transport_priv,
  encrypt_with_transport_pub,
  public_key_pem,
  transport_key_from_pem,
} from "./transport.js";
export {
  DEFAULT_NULL_LIKE_CT_MAX_LEN,
  encrypt_fields_for_storage,
  decrypt_fields_for_use,
  merge_preexisting_ciphertext,
} from "./field_crypto.js";
export type { FieldPair, MergePreexistingOptions } from "./field_crypto.js";
