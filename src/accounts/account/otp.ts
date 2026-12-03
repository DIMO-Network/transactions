import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64 } from "@scure/base";

import { UsageError } from "../errors.js";

/**
 * A P-256 key pair in Turnkey's API-key form: `privateKey` is the 32-byte scalar in hex,
 * `publicKey` the compressed public key in hex (66 characters, 02 or 03 first), as
 * `@turnkey/crypto`'s generateP256KeyPair returns them and `@turnkey/api-key-stamper`'s
 * ApiKeyStamper takes them (`apiPrivateKey`, `apiPublicKey`).
 */
export interface SessionKeyPair {
  privateKey: string;
  publicKey: string;
}

const HEX64 = /^[0-9a-fA-F]{64}$/;

/**
 * `given`, checked and lowercased, or a fresh pair. A given pair whose private key is not a
 * P-256 scalar, or whose public key is not that key's compressed public key, is UsageError
 * `key_pair_invalid`. The message never names the private key.
 */
export function sessionKeyPair(given?: SessionKeyPair): SessionKeyPair {
  if (given === undefined) {
    const sk = p256.utils.randomSecretKey();
    return { privateKey: bytesToHex(sk), publicKey: bytesToHex(p256.getPublicKey(sk, true)) };
  }
  const refuse = (why: string): never => {
    throw new UsageError("key_pair_invalid", `sessionKey: ${why}`);
  };
  if (typeof given?.privateKey !== "string" || !HEX64.test(given.privateKey))
    return refuse("privateKey must be 32 bytes of hex");
  if (typeof given.publicKey !== "string") return refuse("publicKey must be a compressed P-256 public key in hex");
  let derived: string;
  try {
    derived = bytesToHex(p256.getPublicKey(hexToBytes(given.privateKey), true));
  } catch {
    return refuse("privateKey is not a valid P-256 private key");
  }
  if (given.publicKey.toLowerCase() !== derived)
    return refuse("publicKey is not the compressed public key of privateKey");
  return { privateKey: given.privateKey.toLowerCase(), publicKey: derived };
}

/**
 * The claims the SDK reads from a Turnkey OTP verification token, decoded without checking
 * its signature (accounts and Turnkey check it). Anything else is UsageError `token_invalid`.
 */
export function verificationTokenClaims(verificationToken: string): { id: string; public_key: string } {
  const refuse = (why: string): never => {
    throw new UsageError("token_invalid", `verification token: ${why}`);
  };
  const part = typeof verificationToken === "string" ? verificationToken.split(".")[1] : undefined;
  if (!part) return refuse("not a JWT");
  let claims: unknown;
  try {
    // base64url, or base64: @turnkey/core reads the payload with atob, which takes base64.
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = base64.decode(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return refuse("the payload is not base64url JSON");
  }
  if (typeof claims !== "object" || claims === null || Array.isArray(claims))
    return refuse("the payload is not an object");
  const { id, public_key } = claims as Record<string, unknown>;
  if (typeof public_key !== "string" || !public_key) return refuse("no public_key claim");
  if (typeof id !== "string" || !id) return refuse("no id claim");
  return { id, public_key };
}

/**
 * The message an OTP_LOGIN_V2 client signature signs: exactly what `@turnkey/core`'s
 * getClientSignatureMessageForLogin({ verificationToken, sessionPublicKey }).message is,
 * `{"login":{"publicKey":<sessionPublicKey>},"tokenId":<token id>,"type":"USAGE_TYPE_LOGIN"}`
 * (an empty sessionPublicKey falls back to the token's public_key, as core's does). The SDK
 * keeps its own copy so it doesn't depend on `@turnkey/core`; a test pins it to core's output.
 * A token without `id` and `public_key` claims is UsageError `token_invalid`.
 */
export function buildLoginSignatureMessage(verificationToken: string, sessionPublicKey: string): string {
  const claims = verificationTokenClaims(verificationToken);
  return JSON.stringify({
    login: { publicKey: sessionPublicKey || claims.public_key },
    tokenId: claims.id,
    type: "USAGE_TYPE_LOGIN",
  });
}

/**
 * P-256 ECDSA over SHA-256 of the UTF-8 `message`, as r||s (32 bytes each) in lowercase hex:
 * what `@turnkey/api-key-stamper`'s `sign(message, SignatureFormat.Raw)` returns. Byte for
 * byte equal to its pure-JS runtime (RFC 6979 nonces, S not normalised to the low half).
 */
export function signRawP256(message: string, privateKey: string): string {
  return bytesToHex(p256.sign(utf8ToBytes(message), hexToBytes(privateKey), { lowS: false }));
}
