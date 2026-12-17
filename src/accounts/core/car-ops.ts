import { DeactivatedError, InvalidDidError } from "../errors.js";
import { isCommitmentFormat } from "./control.js";
import { decodeDidKey } from "./didkey.js";
import { DID_RE } from "./encoding.js";
import { EncodingError, PolicyError } from "./errors.js";
import type { UnsignedOperation } from "./types.js";

/**
 * The delete marker (did-directory's pkg/control): the only service a car's tombstone may carry,
 * `"dimo_delete": {"type": "DimoDeleteMode", "endpoint": "soft" | "hard"}`. The directory refuses
 * the id and the type on every other operation.
 */
export const DELETE_SERVICE_ID = "dimo_delete";
export const DELETE_SERVICE_TYPE = "DimoDeleteMode";

/**
 * How a car is deleted. `soft` closes the final era and keeps its history for the grants that
 * keep history, as a sale does. `hard` refuses everything inside the final era, the controller
 * included, and the stored data of that era is erased; so is each earlier era it walks back to:
 * across the deleter's own revoke_since, and across a sale whose seller consented (an erasable
 * transfer, PRIOR_ERA_SERVICE_ID). The walk stops at an era a protected sale or the genesis
 * opened; the eras before that stay as after a sale.
 */
export type CarDeleteMode = "soft" | "hard";

/** Throws PolicyError `delete_mode_invalid` unless `mode` is "soft" or "hard". */
export function assertCarDeleteMode(mode: unknown): asserts mode is CarDeleteMode {
  if (mode !== "soft" && mode !== "hard") {
    throw new PolicyError("delete_mode_invalid", `a car is deleted "soft" or "hard", not ${JSON.stringify(mode)}`);
  }
}

/**
 * The prior-era marker (did-directory's pkg/control): the only service a car's dimo_transfer may
 * carry, `"dimo_prior_era": {"type": "DimoPriorEraMode", "endpoint": "protected" | "erasable"}`,
 * the seller's choice about the eras before the sale. A transfer without it is protected. The
 * directory refuses the id and the type on every other operation, and resolution reads erasable
 * only from exactly this shape on the transfer itself.
 */
export const PRIOR_ERA_SERVICE_ID = "dimo_prior_era";
export const PRIOR_ERA_SERVICE_TYPE = "DimoPriorEraMode";

/**
 * The seller's choice at a sale. `protected` (the default): the buyer's hard delete stops at the
 * sale, and the seller's eras keep their history. `erasable`: the seller consents that a later
 * hard delete by the buyer also erases and refuses the eras before the sale (as far back as the
 * seller's own consent, or the seller's own revoke_since, reaches).
 */
export type PriorEraMode = "protected" | "erasable";

/** Throws PolicyError `prior_era_invalid` unless `mode` is "protected" or "erasable". */
export function assertPriorEraMode(mode: unknown): asserts mode is PriorEraMode {
  if (mode !== "protected" && mode !== "erasable") {
    throw new PolicyError(
      "prior_era_invalid",
      `the prior-era choice is "protected" or "erasable", not ${JSON.stringify(mode)}`
    );
  }
}

/** RFC 3339 in UTC to the second, as Go's time.RFC3339 writes it: the fraction is dropped, never rounded up. */
export function rfc3339Seconds(t: Date): string {
  if (!(t instanceof Date) || Number.isNaN(t.getTime())) throw new EncodingError("time_invalid", "not a valid Date");
  const s = t.toISOString();
  if (!/^\d{4}-/.test(s)) throw new EncodingError("time_invalid", `${s} is outside RFC 3339's years`);
  return s.replace(/\.\d{3}Z$/, "Z");
}

/**
 * Car (controlled-asset) DID policy: the custody key is the sole rotation key, and the DID
 * carries no verification methods, aliases or services, only a well-formed control commitment.
 */
export function assertCarDid(op: UnsignedOperation, custodyKey: string): void {
  if (op.rotationKeys.length !== 1 || op.rotationKeys[0] !== custodyKey) {
    throw new PolicyError("rotation_locked", "a car DID's only rotation key is the custody key");
  }
  if (Object.keys(op.verificationMethods).length > 0) {
    throw new PolicyError("controlled_has_methods", "a controlled DID has no verification methods");
  }
  if (op.alsoKnownAs.length > 0) throw new PolicyError("aliases_not_allowed", "a controlled DID has no aliases");
  if (Object.keys(op.services).length > 0)
    throw new PolicyError("services_not_allowed", "a controlled DID has no services");
  if (op.controlCommitment === undefined || !isCommitmentFormat(op.controlCommitment)) {
    throw new PolicyError("commitment_invalid", "controlCommitment must be sha256: plus 32 bytes of base64url");
  }
}

/** Car genesis: the custody key is the sole rotation key; the control commitment is the only state. */
export function buildCarGenesis(args: { custodyKey: string; commitment: string }): UnsignedOperation {
  const op: UnsignedOperation = {
    type: "plc_operation",
    rotationKeys: [args.custodyKey],
    verificationMethods: {},
    alsoKnownAs: [],
    services: {},
    controlCommitment: args.commitment,
    prev: null,
  };
  assertCarDid(op, args.custodyKey);
  return op;
}

/**
 * A car's tombstone: no keys, methods or aliases, the delete marker with `mode` as its only
 * service (always written, soft included), and `effectiveAt`, the time the final era closes, in
 * RFC 3339 to the second. The directory requires `effectiveAt` on a car's tombstone, within 5
 * minutes of its clock and not before the current era's start, so take it from a clock corrected
 * to the servers'. Signed by the custody key that is the head's rotation key.
 */
export function buildCarTombstone(prevCid: string, effectiveAt: Date, mode: CarDeleteMode): UnsignedOperation {
  assertCarDeleteMode(mode);
  return {
    type: "plc_tombstone",
    rotationKeys: [],
    verificationMethods: {},
    alsoKnownAs: [],
    services: { [DELETE_SERVICE_ID]: { type: DELETE_SERVICE_TYPE, endpoint: mode } },
    effectiveAt: rfc3339Seconds(effectiveAt),
    prev: prevCid,
  };
}

/** RFC 3339 as Go's time.Parse(time.RFC3339) reads it: a fraction is allowed, the offset is Z or ±hh:mm. */
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Whether `s` parses as Go's time.Parse(time.RFC3339) parses it (did-directory's parseTimestamp). */
export function isRfc3339(s: unknown): s is string {
  const m = typeof s === "string" ? RFC3339.exec(s) : null;
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const last = new Date(0);
  last.setUTCFullYear(y, mo, 0); // day 0 of the next month: the last day of month `mo`
  const offsetOk = m[7] === undefined || (Number(m[7]) <= 23 && Number(m[8]) <= 59);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= last.getUTCDate() && h <= 23 && mi <= 59 && sec <= 59 && offsetOk;
}

/**
 * A custody change of a car: a dimo_move or a dimo_transfer from `head`, the car's current head
 * operation (its cid is `prev`). `rotationKeys` is the new custody key, alone; `controlCommitment`
 * commits the new controller of record (for a move, to the current era; for a transfer, to the
 * next); `effectiveAt` is RFC 3339, within the directory's 5 minutes of its clock and strictly
 * after the current era's start: take it from custodyChangeAt (accounts/cars) on a clock
 * corrected to the servers'.
 */
export type CarCustodyChange = {
  did: string;
  head: UnsignedOperation;
  prev: string;
  rotationKeys: string[];
  controlCommitment: string;
  effectiveAt: string;
};

/** The checks both builders share, then the operation with no services. */
function custodyChange(type: "dimo_move" | "dimo_transfer", a: CarCustodyChange): UnsignedOperation {
  if (typeof a.did !== "string" || !DID_RE.test(a.did)) throw new InvalidDidError(a.did);
  if (a.head.type === "plc_tombstone") throw new DeactivatedError(a.did);
  if (a.head.controlCommitment === undefined) {
    throw new PolicyError("commitment_invalid", `${a.did}'s head has no control commitment: it is not a car`);
  }
  if (typeof a.prev !== "string" || a.prev === "") throw new PolicyError("prev_invalid", "prev must be the head's cid");
  if (a.rotationKeys.length !== 1) {
    throw new PolicyError("rotation_locked", "a car DID's only rotation key is the custody key");
  }
  const key = a.rotationKeys[0]!;
  try {
    decodeDidKey(key);
  } catch {
    throw new PolicyError("key_invalid", `${JSON.stringify(key)} is not a P-256 or secp256k1 did:key`);
  }
  if (a.controlCommitment === a.head.controlCommitment) {
    throw new PolicyError("commitment_invalid", `a ${type} must set a controlCommitment other than the head's`);
  }
  if (!isRfc3339(a.effectiveAt)) {
    throw new EncodingError("time_invalid", `effectiveAt ${JSON.stringify(a.effectiveAt)} is not RFC 3339`);
  }
  const op: UnsignedOperation = {
    type,
    rotationKeys: [key],
    verificationMethods: {},
    alsoKnownAs: [],
    services: {},
    controlCommitment: a.controlCommitment,
    effectiveAt: a.effectiveAt,
    prev: a.prev,
  };
  assertCarDid(op, key);
  return op;
}

/**
 * A dimo_move: the current era passes to another controller of record, the owner's other
 * account, with no new era (its number, start and history stay; only its commitment changes) and
 * custody rotated to that account's key. The head's custody key signs it. The directory requires
 * the same state as the head apart from custody, so the head must be a plain car (no methods,
 * aliases or services; a prior-era marker the head carries is not copied: the move must not
 * carry it). `log` is the car's operations, oldest first, up to and including `head`: the
 * directory refuses a move to any commitment an operation of the log carried
 * (ValidateMoveCommitment), since an opening of it would verify again (a move back to an era's
 * earlier commitment revives its old holder's opening and grants); so does this builder,
 * PolicyError `commitment_invalid`. Draw a fresh salt for every move. Both accounts' consent is
 * the client's to check: the new custody key's acceptance (custodyAcceptanceText, kind "move").
 * Throws InvalidDidError, DeactivatedError (the head is the car's tombstone), PolicyError
 * (`commitment_invalid`, `prev_invalid`, `rotation_locked`, `key_invalid`,
 * `controlled_has_methods`, `aliases_not_allowed`, `services_not_allowed`) or EncodingError
 * `time_invalid`.
 */
export function buildCarMove(a: CarCustodyChange & { log: readonly UnsignedOperation[] }): UnsignedOperation {
  const op = custodyChange("dimo_move", a);
  if (a.log.some((o) => o.controlCommitment === a.controlCommitment)) {
    throw new PolicyError(
      "commitment_invalid",
      "a dimo_move must set a controlCommitment the car has never held: this one was already held, and an opening of it would verify again"
    );
  }
  if (Object.keys(a.head.verificationMethods).length > 0) {
    throw new PolicyError("controlled_has_methods", "a controlled DID has no verification methods");
  }
  if (a.head.alsoKnownAs.length > 0) throw new PolicyError("aliases_not_allowed", "a controlled DID has no aliases");
  if (Object.keys(a.head.services).some((id) => id !== PRIOR_ERA_SERVICE_ID)) {
    throw new PolicyError("services_not_allowed", "a controlled DID has no services but a sale's prior-era marker");
  }
  return op;
}

/**
 * A dimo_transfer: a sale (or any transfer to another controller) starts the next era under the
 * buyer's commitment and custody key, at `effectiveAt`. Its only service is the prior-era marker
 * with the seller's choice, written for protected too; it never copies the head's services. The
 * seller's head custody key signs it. Throws as buildCarMove does, and PolicyError
 * `prior_era_invalid`.
 */
export function buildCarTransfer(a: CarCustodyChange & { priorEra: PriorEraMode }): UnsignedOperation {
  assertPriorEraMode(a.priorEra);
  const op = custodyChange("dimo_transfer", a);
  op.services = { [PRIOR_ERA_SERVICE_ID]: { type: PRIOR_ERA_SERVICE_TYPE, endpoint: a.priorEra } };
  return op;
}
