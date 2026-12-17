import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";

import { EncodingError } from "./errors.js";

/** The private data that opens a control commitment (did-directory's control.Opening). */
export type ControlOpening = { controller: string; era: number; salt: string };

export const COMMITMENT_PREFIX = "sha256:";
const SALT_LEN = 32;
const DOMAIN = utf8ToBytes("dimo-control-commitment-v1");

const bad = (message: string): EncodingError => new EncodingError("control_invalid", message);

/** 32 random bytes, base64url without padding. */
export function newControlSalt(): string {
  return base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(SALT_LEN)));
}

/**
 * did-directory's control.Commit: "sha256:" + base64url(sha256(domain || len32(controller) ||
 * controller || u64be(era) || salt)). Throws EncodingError for an empty controller, a salt
 * that is not 32 bytes of base64url, or an era that is not a safe non-negative integer.
 */
export function controlCommitment(o: ControlOpening): string {
  if (o.controller === "") throw bad("controller is required");
  if (!Number.isSafeInteger(o.era) || o.era < 0) throw bad(`era must be a safe non-negative integer, got ${o.era}`);
  let salt: Uint8Array;
  try {
    salt = base64urlnopad.decode(o.salt);
  } catch (cause) {
    throw new EncodingError("control_invalid", "salt is not base64url without padding", { cause });
  }
  if (salt.length !== SALT_LEN) throw bad(`salt must be ${SALT_LEN} bytes, got ${salt.length}`);

  const controller = utf8ToBytes(o.controller);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, controller.length, false);
  const era = new Uint8Array(8);
  new DataView(era.buffer).setBigUint64(0, BigInt(o.era), false);
  return COMMITMENT_PREFIX + base64urlnopad.encode(sha256(concatBytes(DOMAIN, len, controller, era, salt)));
}

/** True when `o` opens `commitment`. A malformed commitment or opening is false, not a throw. */
export function verifyControlOpening(commitment: string, o: ControlOpening): boolean {
  try {
    const expected = utf8ToBytes(controlCommitment(o));
    const got = utf8ToBytes(commitment);
    if (expected.length !== got.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected[i]! ^ got[i]!;
    return diff === 0;
  } catch {
    return false;
  }
}

/** True for "sha256:" followed by the base64url (no padding) of exactly 32 bytes. */
export function isCommitmentFormat(s: string): boolean {
  if (!s.startsWith(COMMITMENT_PREFIX)) return false;
  try {
    return base64urlnopad.decode(s.slice(COMMITMENT_PREFIX.length)).length === 32;
  } catch {
    return false;
  }
}
