/**
 * Transport-key primitives for wrapping conversation keys.
 *
 * Mirror of Python `flops_agent/crypto/transport.py`.
 */
import crypto from "node:crypto";

export class TransportError extends Error {
  override readonly name = "TransportError";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class TransportKey {
  private readonly _private_key: crypto.KeyObject;
  private readonly _public_key: crypto.KeyObject;
  private readonly _public_pem: string;

  constructor(private_key: crypto.KeyObject, public_pem: string) {
    this._private_key = private_key;
    this._public_key = crypto.createPublicKey(private_key);
    this._public_pem = public_pem;
    Object.freeze(this);
  }

  /** The PEM serialization of this key's public half. */
  get public_pem(): string {
    return this._public_pem;
  }

  /** Decrypt RSA-OAEP-SHA256 ciphertext with this key. */
  decrypt(ciphertext: Uint8Array): Buffer {
    return crypto.privateDecrypt(
      {
        key: this._private_key,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      ciphertext,
    );
  }

  /** Encrypt plaintext using this key's public RSA-OAEP-SHA256 half. */
  encrypt(plaintext: Uint8Array): Buffer {
    return crypto.publicEncrypt(
      {
        key: this._public_key,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      plaintext,
    );
  }
}

/** Validate PEM bytes and return an explicit transport-key dependency. */
export function transport_key_from_pem(pem: Uint8Array): TransportKey {
  if (!(pem instanceof Uint8Array)) {
    throw new TransportError("transport PEM must be bytes");
  }
  let private_key: crypto.KeyObject;
  try {
    private_key = crypto.createPrivateKey({
      key: Buffer.from(pem.buffer, pem.byteOffset, pem.byteLength),
      format: "pem",
    });
  } catch (exc) {
    throw new TransportError(`invalid transport PEM: ${exc instanceof Error ? exc.message : String(exc)}`, {
      cause: exc,
    });
  }
  if (private_key.asymmetricKeyType !== "rsa") {
    throw new TransportError("transport key is not RSA");
  }
  const keySize = private_key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (keySize < 2048) {
    throw new TransportError(`transport key too small (${keySize} bits)`);
  }

  const public_pem = crypto
    .createPublicKey(private_key)
    .export({ type: "spki", format: "pem" })
    .toString();

  return new TransportKey(private_key, public_pem);
}

function _require_transport_key(key: unknown): TransportKey {
  if (!(key instanceof TransportKey)) {
    throw new TransportError("transport key must be a TransportKey");
  }
  return key;
}

/** Return the public PEM derived from the explicitly supplied key. */
export function public_key_pem(key: TransportKey): string {
  return _require_transport_key(key).public_pem;
}

/** Decrypt an RSA-OAEP-SHA256 wrapped conversation key with `key`. */
export function decrypt_with_transport_priv(key: TransportKey, ciphertext: Uint8Array): Buffer {
  if (!(ciphertext instanceof Uint8Array)) {
    throw new TransportError("ciphertext must be bytes");
  }
  try {
    return _require_transport_key(key).decrypt(
      Buffer.from(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength),
    );
  } catch (exc) {
    if (exc instanceof TransportError) {
      throw exc;
    }
    throw new TransportError(`transport decrypt failed: ${exc instanceof Error ? exc.message : String(exc)}`, {
      cause: exc,
    });
  }
}

/** Wrap a key with `key`'s public RSA-OAEP-SHA256 key. */
export function encrypt_with_transport_pub(key: TransportKey, plaintext: Uint8Array): Buffer {
  if (!(plaintext instanceof Uint8Array)) {
    throw new TransportError("plaintext must be bytes");
  }
  try {
    return _require_transport_key(key).encrypt(
      Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength),
    );
  } catch (exc) {
    if (exc instanceof TransportError) {
      throw exc;
    }
    throw new TransportError(`transport encrypt failed: ${exc instanceof Error ? exc.message : String(exc)}`, {
      cause: exc,
    });
  }
}
