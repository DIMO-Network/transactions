import { isCommitmentFormat } from "./control.js";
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
 * included, and the stored data of that era is erased; the eras before it stay as after a sale.
 */
export type CarDeleteMode = "soft" | "hard";

/** Throws PolicyError `delete_mode_invalid` unless `mode` is "soft" or "hard". */
export function assertCarDeleteMode(mode: unknown): asserts mode is CarDeleteMode {
  if (mode !== "soft" && mode !== "hard") {
    throw new PolicyError("delete_mode_invalid", `a car is deleted "soft" or "hard", not ${JSON.stringify(mode)}`);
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
