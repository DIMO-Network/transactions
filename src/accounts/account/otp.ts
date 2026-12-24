import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64 } from "@scure/base";

import { normalizeUrl, type SdkConfig, send, unboundFetch } from "../config.js";
import { AccountsError, TurnkeyError, UsageError } from "../errors.js";
import { accountsJson } from "./response.js";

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
  // Proper base64url, as the login decodes it. @turnkey/core reads the payload with atob, which
  // throws on - and _: for a payload with neither, both decode the same bytes.
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return refuse("the payload is not base64url");
  let claims: unknown;
  try {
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
 * It reads the token payload as proper base64url, where core's atob throws on - and _.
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

/** OTP_LOGIN_V2's `clientSignature`: the token's key signing buildLoginSignatureMessage. */
export interface ClientSignature {
  /** The verification token's `public_key`, as the token names it. */
  publicKey: string;
  scheme: "CLIENT_SIGNATURE_SCHEME_API_P256";
  message: string;
  /** signRawP256(message) with the session key. */
  signature: string;
}

/** What a one-time code proves: an emailed one, ready for POST /api/v2/login/email or /api/v2/accounts. */
export interface EmailCodeProof {
  verificationToken: string;
  sessionKey: SessionKeyPair;
  clientSignature: ClientSignature;
}

export interface EmailCodeArgs {
  email: string;
  codeId: string;
  /** The code the person typed. It is sealed on the device and never sent as it is. */
  code: string;
  /** requestEmailCode's `encryptionTarget` for this `codeId`. */
  encryptionTarget: string;
  /** The key the token is bound to and the session will be; a fresh P-256 pair by default. */
  sessionKey?: SessionKeyPair;
}

/** Two hex P-256 public keys (compressed or not) that are the same point. */
function sameP256Key(a: string, b: string): boolean {
  try {
    return p256.Point.fromHex(a).equals(p256.Point.fromHex(b));
  } catch {
    return false;
  }
}

/**
 * Seal `code` and the session public key to Turnkey's enclave (`@turnkey/crypto`
 * encryptOtpCodeToBundle, which first checks the enclave's signature on the target).
 */
async function sealCode(code: string, encryptionTarget: string, publicKey: string): Promise<string> {
  // Loaded on first use: an app's bundler can keep it out of screens that never seal a code.
  const { encryptOtpCodeToBundle } = await import("@turnkey/crypto");
  try {
    return await encryptOtpCodeToBundle(code, encryptionTarget, publicKey);
  } catch (cause) {
    throw new TurnkeyError(
      "encryption_target_invalid",
      "the code's encryption target is not one Turnkey's enclave signed; request a new code",
      { cause }
    );
  }
}

/**
 * Steps 2 and 4 of the code flow, on the device: seal the code with the session key, trade
 * the sealed bundle at POST /api/v2/email-codes/verify for a verification token bound to that
 * key, and sign the login message with it. Nothing is sent before the session key and the
 * encryption target check out (UsageError `key_pair_invalid`, TurnkeyError
 * `encryption_target_invalid`). A token that is not bound to the session key is AccountsError
 * `invalid_response`, and nothing is signed for it.
 */
export async function proveEmailCode(cfg: SdkConfig, args: EmailCodeArgs): Promise<EmailCodeProof> {
  return proveCode(cfg, "/email-codes/verify", { email: args.email }, args);
}

/**
 * proveEmailCode's steps, for a code sent to `to` and verified at `route`. `secrets` never
 * show in an error made from accounts' answer.
 */
export async function proveCode(
  cfg: SdkConfig,
  route: "/email-codes/verify" | "/phone-codes/verify",
  to: { email: string } | { phone: string },
  args: Omit<EmailCodeArgs, "email">,
  secrets?: readonly string[]
): Promise<EmailCodeProof> {
  const sessionKey = sessionKeyPair(args.sessionKey);
  const encryptedOtpBundle = await sealCode(args.code, args.encryptionTarget, sessionKey.publicKey);
  const res = await send(unboundFetch(cfg), "accounts", `${normalizeUrl(cfg.accountsUrl)}/api/v2${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...to, codeId: args.codeId, encryptedOtpBundle }),
  });
  const { verificationToken } = await accountsJson<{ verificationToken: string }>(
    res,
    (b) => typeof b.verificationToken === "string",
    secrets
  );
  let claims: { public_key: string };
  try {
    claims = verificationTokenClaims(verificationToken);
  } catch {
    throw new AccountsError("invalid_response", res.status, "the verification token has no id and public_key claims");
  }
  if (!sameP256Key(claims.public_key, sessionKey.publicKey)) {
    throw new AccountsError("invalid_response", res.status, "the verification token is bound to another key");
  }
  const message = buildLoginSignatureMessage(verificationToken, sessionKey.publicKey);
  return {
    verificationToken,
    sessionKey,
    clientSignature: {
      publicKey: claims.public_key,
      scheme: "CLIENT_SIGNATURE_SCHEME_API_P256",
      message,
      signature: signRawP256(message, sessionKey.privateKey),
    },
  };
}
