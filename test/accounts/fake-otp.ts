/**
 * A stand-in for Turnkey's OTP enclave (INIT_OTP_V3 / VERIFY_OTP_V2), for tests.
 *
 * `encryptOtpCodeToBundle` checks the encryption target's signature against Turnkey's
 * production key, which tests can't sign with. Tests that seal a code swap in
 * ENCLAVE_SIGNER_PUBLIC with:
 *
 *   vi.mock("@turnkey/crypto", async (importOriginal) =>
 *     (await import("./fake-otp.js")).withTestEnclaveSigner(await importOriginal()));
 *
 * This module must not import @turnkey/crypto at load (the mock factory imports it): it
 * loads the real module lazily with vi.importActual.
 */
import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { vi } from "vitest";

type TurnkeyCrypto = typeof import("@turnkey/crypto");

const ENCLAVE_SIGNER_PRIVATE = hexToBytes("a1".repeat(32));
/** The test enclave's signing key, uncompressed hex (as Turnkey's bundles carry it). */
export const ENCLAVE_SIGNER_PUBLIC = bytesToHex(p256.getPublicKey(ENCLAVE_SIGNER_PRIVATE, false));

/** @turnkey/crypto with encryptOtpCodeToBundle checking targets against the test enclave's key. */
export function withTestEnclaveSigner(real: TurnkeyCrypto): TurnkeyCrypto {
  return {
    ...real,
    encryptOtpCodeToBundle: (code: string, target: string, publicKey: string) =>
      real.encryptOtpCodeToBundle(code, target, publicKey, ENCLAVE_SIGNER_PUBLIC),
  };
}

/** One INIT_OTP_V3: a signed encryption target, and the enclave's view of what was sealed to it. */
export function fakeEnclave(signer: Uint8Array = ENCLAVE_SIGNER_PRIVATE) {
  const targetPrivate = p256.utils.randomSecretKey();
  const data = bytesToHex(
    utf8ToBytes(JSON.stringify({ targetPublic: bytesToHex(p256.getPublicKey(targetPrivate, false)) }))
  );
  const dataSignature = bytesToHex(p256.sign(hexToBytes(data), signer, { format: "der" }));
  const encryptionTarget = JSON.stringify({
    version: "v1.0.0",
    data,
    dataSignature,
    enclaveQuorumPublic: ENCLAVE_SIGNER_PUBLIC,
  });
  /** Decrypt a sealed bundle as VERIFY_OTP_V2 does: `{ otp_code, public_key }`. */
  async function open(bundle: string): Promise<{ otp_code: string; public_key: string }> {
    const { hpkeDecrypt } = await vi.importActual<TurnkeyCrypto>("@turnkey/crypto");
    const { encappedPublic, ciphertext } = JSON.parse(bundle) as { encappedPublic: string; ciphertext: string };
    const plain = hpkeDecrypt({
      ciphertextBuf: hexToBytes(ciphertext),
      encappedKeyBuf: hexToBytes(encappedPublic),
      receiverPriv: bytesToHex(targetPrivate),
    });
    return JSON.parse(new TextDecoder().decode(plain)) as { otp_code: string; public_key: string };
  }
  return { encryptionTarget, open };
}

const enc = (o: unknown): string => base64urlnopad.encode(utf8ToBytes(JSON.stringify(o)));

/** A verification token shaped like VERIFY_OTP_V2's (the signature is a placeholder: the SDK never checks it). */
export function verificationToken(claims: Record<string, unknown>): string {
  return `${enc({ alg: "ES256", typ: "JWT" })}.${enc(claims)}.${base64urlnopad.encode(new Uint8Array(64))}`;
}

export const TOKEN_ID = "3f1c2b9e-7d4a-4e8b-9c1d-5a6b7c8d9e0f";

/** VERIFY_OTP_V2's claims for `publicKey`. */
export const tokenClaims = (publicKey: string, over: Record<string, unknown> = {}) => ({
  id: TOKEN_ID,
  verification_type: "OTP_TYPE_EMAIL",
  contact: "a@b.c",
  organization_id: "parent",
  public_key: publicKey,
  exp: String(Date.now() + 600_000),
  ...over,
});

/** Every key and string value in a JSON body, at any depth. */
export function jsonLeaves(v: unknown, out: { keys: string[]; strings: string[] } = { keys: [], strings: [] }) {
  if (typeof v === "string") out.strings.push(v);
  else if (Array.isArray(v)) v.forEach((x) => jsonLeaves(x, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.keys.push(k);
      jsonLeaves(x, out);
    }
  }
  return out;
}
