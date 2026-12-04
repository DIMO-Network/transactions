import { isCommitmentFormat } from "./control.js";
import { PolicyError } from "./errors.js";
import type { UnsignedOperation } from "./types.js";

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
