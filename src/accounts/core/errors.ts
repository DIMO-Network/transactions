/**
 * Base class of every error the SDK throws. `code` is a stable, machine-readable string;
 * branch on it (or on the subclass), never on `message`.
 */
export class AccountSdkError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AccountSdkError";
    this.code = code;
  }
}

export type PolicyErrorCode =
  | "wallet_required"
  | "rotation_locked"
  | "fragment_reserved"
  | "fragment_invalid"
  | "key_invalid"
  | "key_removed"
  | "proof_invalid"
  | "alias_invalid"
  | "services_not_allowed"
  | "rotation_keys"
  | "fragment_not_allowed"
  | "root_key_type"
  | "controlled_has_methods"
  | "aliases_not_allowed"
  | "commitment_invalid"
  | "service_invalid"
  | "service_conflict"
  | "custody_key_missing"
  | "app_profile_invalid"
  | "methods_required"
  | "delete_mode_invalid"
  | "prior_era_invalid"
  | "prev_invalid"
  | "custody_acceptance_invalid";

/** An operation would break the person-, org-, car- or app-DID policy (spec §5), or a key failed proof of possession. */
export class PolicyError extends AccountSdkError {
  declare readonly code: PolicyErrorCode;
  constructor(code: PolicyErrorCode, message: string) {
    super(code, message);
    this.name = "PolicyError";
  }
}

/**
 * appProfile read a DID whose app profile (`dimo_app` and the `dimo_redirect_<n>` services)
 * is present but breaks the profile rules: a bad name or redirect URI, a duplicate redirect,
 * an id and type that do not go together, or app services on a controlled DID. The message
 * says which. A document did-directory serves never has one; treat the DID as having no
 * usable profile.
 */
export class InvalidAppProfileError extends AccountSdkError {
  declare readonly code: "app_profile_invalid";
  constructor(message: string) {
    super("app_profile_invalid", message);
    this.name = "InvalidAppProfileError";
  }
}

export type EncodingErrorCode =
  | "lone_surrogate"
  | "did_key_invalid"
  | "signature_invalid"
  | "address_invalid"
  | "utf8_invalid"
  | "control_invalid"
  | "odrl_unsupported"
  | "time_invalid";

/** Input that cannot be encoded the way did-directory's Go code encodes it. */
export class EncodingError extends AccountSdkError {
  declare readonly code: EncodingErrorCode;
  constructor(code: EncodingErrorCode, message: string, options?: { cause?: unknown }) {
    super(code, message, options);
    this.name = "EncodingError";
  }
}
