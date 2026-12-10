/**
 * did-directory's operation types. A car (controlled DID) also takes `dimo_transfer`, which
 * starts a new control era under a new controller at `effectiveAt`, and `dimo_revoke_since`,
 * which records a compromise window [`revokeSince`, `effectiveAt`] and starts a new era under
 * the same controller.
 */
export type OperationType = "plc_operation" | "plc_tombstone" | "dimo_transfer" | "dimo_revoke_since";

export type UnsignedOperation = {
  type: OperationType;
  rotationKeys: string[];
  verificationMethods: Record<string, string>;
  alsoKnownAs: string[];
  services: Record<string, { type: string; endpoint: string }>;
  /** Controlled assets (car DIDs): "sha256:" + base64url of the controller commitment. Omitted when unset. */
  controlCommitment?: string;
  /**
   * RFC 3339: when a transfer or revoke_since starts the new era, or when a car's tombstone
   * closes the final one. The directory holds it to within 5 minutes of its clock. Omitted when unset.
   */
  effectiveAt?: string;
  /** RFC 3339: the start of a revoke_since's compromise window, before effectiveAt. Omitted when unset. */
  revokeSince?: string;
  prev: string | null;
};

export type Operation = UnsignedOperation & { sig: string };

export type KeyCurve = "p256" | "secp256k1";
