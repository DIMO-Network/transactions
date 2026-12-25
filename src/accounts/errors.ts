import type { EmailCodeProof } from "./account/otp.js";
import { AccountSdkError } from "./core/errors.js";

export {
  AccountSdkError,
  EncodingError,
  type EncodingErrorCode,
  InvalidAppProfileError,
  PolicyError,
  type PolicyErrorCode,
} from "./core/errors.js";

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** The service a request went to. */
export type SdkService = "accounts" | "dauth" | "directory" | "org host" | "turnkey";

/**
 * fetch itself rejected (offline, DNS, TLS, CORS, abort) on a call to accounts, dauth,
 * the directory or Turnkey. The request may or may not have reached the server, so the outcome
 * is unknown: re-read state before retrying a write. `cause` is fetch's error.
 */
export class NetworkError extends AccountSdkError {
  readonly service: SdkService;
  constructor(service: SdkService, cause: unknown) {
    super("network_error", `${service} request failed: ${describe(cause)}`, {
      cause,
    });
    this.name = "NetworkError";
    this.service = service;
  }
}

/** The directory's head moved (409): the op's prev no longer matches. Re-read and retry. */
export class HeadMovedError extends AccountSdkError {
  constructor(message = "directory head moved") {
    super("head_moved", message);
    this.name = "HeadMovedError";
  }
}

/** The DID has been deactivated: its last operation is a tombstone (or resolve returned 410). */
export class DeactivatedError extends AccountSdkError {
  readonly did: string;
  constructor(did: string) {
    super("did_deactivated", `DID ${did} is deactivated`);
    this.name = "DeactivatedError";
    this.did = did;
  }
}

/** The directory rejected the operation (4xx other than 409). */
export class DirectoryRejectedError extends AccountSdkError {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status = 400, body?: unknown) {
    super("directory_rejected", message);
    this.name = "DirectoryRejectedError";
    this.status = status;
    this.body = body;
  }
}

/** The DID is not the exact derived form did:dimo:<24 lowercase base32 chars>. */
export class InvalidDidError extends AccountSdkError {
  constructor(did: string) {
    super("did_invalid", `invalid DID: ${JSON.stringify(did)}`);
    this.name = "InvalidDidError";
  }
}

/** A genesis was submitted for a DID that already exists (409 on create). */
export class DidExistsError extends AccountSdkError {
  constructor(message = "DID already exists") {
    super("did_exists", message);
    this.name = "DidExistsError";
  }
}

/**
 * claimDid found the DID's verified audit log in a state it did not make itself.
 * Whoever could sign with the wallet before the claim (for a v1 account, DIMO's Turnkey
 * API key) could have added a key or changed the rotation keys, and a planted key would
 * keep working after the claim, so claimDid refuses. Three cases:
 * - `did_unexpected_state`, `linked: false`: found before signing in (the DID exists with
 *   operations claimDid did not make); nothing was linked.
 * - `did_unexpected_state`, `linked: true`: found right after PUT /me/did linked the DID
 *   (an operation appended before the handover that accounts' check did not see). The DID
 *   is linked and only the wallet can sign it now: remove the listed keys with
 *   removeDeviceKey, then add the signing key with addDeviceKey.
 * - `did_unlinkable`: the DID already holds the caller's `signingKey` as `#signing`, but
 *   the account is not linked to it, and accounts links only a bare genesis, so it can
 *   never be claimed.
 * `unexpectedKeys` maps each verification-method fragment the genesis has beyond `wallet`,
 * or the head has beyond `wallet` and the caller's `#signing`, to its did:key;
 * `rotationKeys` are the head's; `operations` is the verified log's length.
 */
export class UnexpectedDidStateError extends AccountSdkError {
  declare readonly code: "did_unexpected_state" | "did_unlinkable";
  readonly did: string;
  readonly unexpectedKeys: Readonly<Record<string, string>>;
  readonly rotationKeys: readonly string[];
  readonly operations: number;
  /** True when PUT /me/did had already linked the DID to the account. */
  readonly linked: boolean;
  constructor(
    did: string,
    state: {
      unexpectedKeys: Record<string, string>;
      rotationKeys: readonly string[];
      operations: number;
      linked?: boolean;
      unlinkable?: boolean;
    }
  ) {
    const keys = Object.entries(state.unexpectedKeys).map(([fragment, key]) => `${fragment}=${key}`);
    const found = `${state.operations} operations; unexpected keys: ${keys.join(", ") || "none"}; rotation keys: ${
      state.rotationKeys.join(", ") || "none"
    }`;
    const message = state.unlinkable
      ? `DID ${did} already holds this signingKey as #signing, but this account is not linked to it, and accounts links only a bare genesis: this DID cannot be claimed`
      : state.linked
        ? `DID ${did} is linked, but its log changed before the handover (${found}); only the wallet can sign it now: remove those keys with removeDeviceKey, then add the signing key with addDeviceKey`
        : `DID ${did} already exists, but not as the bare genesis claimDid makes (${found})`;
    super(state.unlinkable ? "did_unlinkable" : "did_unexpected_state", message);
    this.name = "UnexpectedDidStateError";
    this.did = did;
    this.unexpectedKeys = { ...state.unexpectedKeys };
    this.rotationKeys = [...state.rotationKeys];
    this.operations = state.operations;
    this.linked = state.linked ?? false;
  }
}

/** The DID is unknown to the directory. */
export class DidNotFoundError extends AccountSdkError {
  readonly did: string;
  constructor(did: string) {
    super("did_not_found", `DID ${did} not found`);
    this.name = "DidNotFoundError";
    this.did = did;
  }
}

/**
 * The directory answered 5xx. The outcome of a write is unknown: re-read the head before
 * retrying. The key-change helpers are idempotent, so calling them again is safe.
 */
export class DirectoryUnavailableError extends AccountSdkError {
  readonly status: number | undefined;
  constructor(message: string, status?: number, options?: { cause?: unknown }) {
    super("directory_unavailable", message, options);
    this.name = "DirectoryUnavailableError";
    this.status = status;
  }
}

/**
 * The directory returned data that does not check out: a malformed body, an audit log
 * whose CIDs, prev links, DID derivation or signatures do not verify, or a submit
 * response whose CID is not the operation's. Never retryable; nothing was signed.
 */
export class DirectoryIntegrityError extends AccountSdkError {
  readonly did: string;
  constructor(did: string, message: string, options?: { cause?: unknown }) {
    super("directory_integrity", `${did}: ${message}`, options);
    this.name = "DirectoryIntegrityError";
    this.did = did;
  }
}

/**
 * dauth rejected a sign-in step. `code` is dauth's OAuth-style error code (e.g. invalid_grant).
 * For 503 and 429 (which signIn retries before giving up), `retryAfterSeconds` is dauth's
 * Retry-After when it was an integer number of seconds.
 */
export class SigninError extends AccountSdkError {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  constructor(code: string, description: string, status: number, retryAfterSeconds?: number) {
    super(code, `${code}: ${description}`);
    this.name = "SigninError";
    this.status = status;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * dauth refused the token because the key that signed in may not get a scope it asked for
 * (403 `key_not_allowed`, "approve needs a rotation key"): dauth grants `approve` only when
 * that key is also one of the DID's rotation keys. A person gets `approve` by signing in
 * with `#wallet`, an org with `#signing` (its root). `fragment` is the key that signed in.
 * The SDK never switches keys for you: sign in again with the right one.
 */
export class KeyNotAllowedError extends SigninError {
  declare readonly code: "key_not_allowed";
  readonly fragment: string;
  constructor(description: string, status: number, fragment: string) {
    super("key_not_allowed", `${description} (signed in with #${fragment})`, status);
    this.name = "KeyNotAllowedError";
    this.fragment = fragment;
  }
}

/**
 * redeemSignInCode was given a code that is not one appSignInCode makes: base64url (no
 * padding) of UTF-8 JSON with exactly `nonce`, `signature` and `key`, each a non-empty
 * string. Nothing was sent. The code came in on the redirect, so treat this as a failed
 * sign-in, not a bug.
 */
export class InvalidSignInCodeError extends AccountSdkError {
  declare readonly code: "sign_in_code_invalid";
  constructor(message: string) {
    super("sign_in_code_invalid", message);
    this.name = "InvalidSignInCodeError";
  }
}

export type SignInTokenErrorCode = "token_malformed" | "audience_mismatch" | "key_mismatch" | "subject_invalid";

/**
 * dauth issued a token for the redeemed code, but it is not a sign-in to this app:
 * `token_malformed` (not a JWT with a JSON claim set), `audience_mismatch` (`aud` does not
 * contain the app's DID), `key_mismatch` (`cnf.jkt` is not the DPoP key's thumbprint) or
 * `subject_invalid` (`sub` is not a did:dimo DID). Don't use the token.
 */
export class SignInTokenError extends AccountSdkError {
  declare readonly code: SignInTokenErrorCode;
  constructor(code: SignInTokenErrorCode, message: string) {
    super(code, message);
    this.name = "SignInTokenError";
  }
}

/**
 * The device clock and dauth's (the challenge's `Issued At`) differ by more than 24 hours.
 * signIn refuses before signing rather than stamp every DPoP proof with a clock that far
 * off: fix the device clock and sign in again. `offsetMs` is dauth's clock minus the
 * device's, as measured.
 */
export class ClockSkewError extends AccountSdkError {
  declare readonly code: "clock_skew";
  readonly offsetMs: number;
  constructor(offsetMs: number) {
    super(
      "clock_skew",
      `the device clock and dauth's differ by ${Math.round(Math.abs(offsetMs) / 1000)} s (more than 24 h); fix the device clock and sign in again`
    );
    this.name = "ClockSkewError";
    this.offsetMs = offsetMs;
  }
}

/** Retry-After as whole seconds. An HTTP-date, a negative or any other value is ignored (undefined). */
export function parseRetryAfter(header: string | null | undefined): number | undefined {
  const h = header?.trim();
  return h !== undefined && /^\d+$/.test(h) ? Number(h) : undefined;
}

/**
 * The accounts service returned an error, built from its `{error:{code,message}}` body.
 * `code` is the server's own code and stays a plain string: the server's envelope is open,
 * so new codes can appear without an SDK release (the SDK adds `invalid_response` for a
 * 2xx body that was not the expected JSON, and `unknown_error` for a body without a code).
 * `retryAfterSeconds` is the response's Retry-After when it was an integer number of seconds.
 * `details` holds the fields the server put beside `code` and `message`, such as `last2` of
 * `has_other_phone`. Absent when there are none.
 */
export class AccountsError extends AccountSdkError {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  constructor(
    code: string,
    status: number,
    message: string,
    retryAfterSeconds?: number,
    details?: Readonly<Record<string, unknown>>
  ) {
    super(code, `${code}: ${message}`);
    this.name = "AccountsError";
    this.status = status;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
    if (details !== undefined) this.details = details;
  }

  /**
   * Read a non-ok accounts response into an AccountsError (tolerates non-JSON bodies).
   * `clean` takes what must not be repeated out of the message and the details: apps log
   * errors, and send them to error reporters.
   */
  static async fromResponse(res: Response, clean: (text: string) => string = (t) => t): Promise<AccountsError> {
    let code = "unknown_error";
    let message = `accounts returned HTTP ${res.status}`;
    let details: Record<string, unknown> | undefined;
    try {
      const e = (JSON.parse(await res.text()) as { error?: unknown } | null)?.error;
      if (typeof e === "object" && e !== null) {
        const { code: c, message: m, ...rest } = e as Record<string, unknown>;
        if (typeof c === "string") code = c;
        if (typeof m === "string") message = clean(m);
        if (Object.keys(rest).length > 0) details = cleanJson(rest, clean) as Record<string, unknown>;
      }
    } catch {
      /* non-JSON body */
    }
    return new AccountsError(code, res.status, message, parseRetryAfter(res.headers.get("retry-after")), details);
  }
}

/** `value` (parsed JSON) with `clean` run over every string, number and field name in it. */
function cleanJson(value: unknown, clean: (text: string) => string): unknown {
  if (typeof value === "string") return clean(value);
  if (typeof value === "number") return clean(String(value)) === String(value) ? value : clean(String(value));
  if (Array.isArray(value)) return value.map((v) => cleanJson(v, clean));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), cleanJson(v, clean)]));
}

/**
 * loginWithEmail's code was proven, but accounts has no account for the email (404
 * `not_found`, "no account for this email"). Sign the person up: signUpWithEmail with the
 * same proof (the code is not used up by this answer).
 */
export class NoAccountError extends AccountsError {
  declare readonly code: "not_found";
  /**
   * The email-code proof loginWithEmail built and sent: pass it to signUpWithEmail as `proof`
   * (`signUpWithEmail(cfg, { email, codeId, proof: e.proof })`). Don't verify the code again.
   * Always set by loginWithEmail; the constructor parameter is optional only so that older
   * `new NoAccountError(message, retryAfterSeconds)` calls still compile.
   *
   * The proof holds the session private key and the verification token, so it is a
   * non-enumerable property: JSON.stringify, Object.keys, spread, util.inspect and error
   * reporters that copy enumerable fields (Sentry's ExtraErrorData) do not see it.
   */
  declare readonly proof: EmailCodeProof;
  constructor(message: string, retryAfterSeconds?: number, proof?: EmailCodeProof) {
    super("not_found", 404, message, retryAfterSeconds);
    this.name = "NoAccountError";
    Object.defineProperty(this, "proof", { value: proof, enumerable: false, writable: false, configurable: false });
  }

  /** The error's public fields; never the proof. */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      status: this.status,
      message: this.message,
      retryAfterSeconds: this.retryAfterSeconds,
    };
  }

  /** util.inspect / console.log output without the proof. */
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `${this.name}: ${this.message} { code: '${this.code}', status: ${this.status} }`;
  }
}

/**
 * loginWithPhone's proof is good, but the number signs in to no account (404 `not_found`). Keep
 * the PhoneCodeProof in memory, ask for the person's email, sign them in or up by email with
 * `sessionKey: proof.sessionKey`, then call attachPhone with the proof.
 *
 * It doesn't mean that no account has the number. One may, while its email isn't verified or
 * Turnkey no longer holds the number for it, so attachPhone can still answer
 * `on_another_account` or `cannot_hold_phone`.
 *
 * The proof is not on this error, because apps log errors and it holds the number, a token and a
 * private key.
 */
export class NoPhoneAccountError extends AccountsError {
  declare readonly code: "not_found";
  constructor(message: string, retryAfterSeconds?: number) {
    super("not_found", 404, message, retryAfterSeconds);
    this.name = "NoPhoneAccountError";
  }
}

/**
 * Signup (POST /api/v2/accounts) answered 409 `link_required`: the email belongs to an
 * existing v1 account that signup can't take over, because its email was never proven or
 * its user is already a root of the sub-org. Don't retry signup. Log in with the account's
 * v1 passkey (loginWithPasskey, then a Turnkey signer for its wallet) and call claimDid,
 * which creates the DID and links it with PUT /api/v2/me/did.
 */
export class LinkRequiredError extends AccountsError {
  declare readonly code: "link_required";
  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super("link_required", status, message, retryAfterSeconds);
    this.name = "LinkRequiredError";
  }
}

/**
 * PUT /api/v2/me/did answered 409 `remove_phone_first`: DIMO is already off this v1
 * sub-org's root, and the end user still has a phone number on Turnkey, which accounts can
 * no longer clear. Call removePhone with the user's own Turnkey session (the same passkey
 * or session stamper used for the sub-org), then claimDid again.
 */
export class RemovePhoneFirstError extends AccountsError {
  declare readonly code: "remove_phone_first";
  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super("remove_phone_first", status, message, retryAfterSeconds);
    this.name = "RemovePhoneFirstError";
  }
}

/**
 * DELETE /api/v2/me answered 409 `sole_org_admin` (cross-repo contract 3): the account is
 * the only admin of one or more orgs, and deleting it would leave them with no admin, so
 * accounts kept it. deleteAccount stops there and drops the tombstone it signed (resumeDelete
 * leaves the caller's `pending` as it was); neither touches the Turnkey sub-org or the DID.
 * `orgs` holds those orgs' DIDs, from the body's `orgs` field (DID strings or `{ did }`
 * objects, in the error object or beside it) or, when that yields none, the `did:dimo:` DIDs
 * the message names; it can be empty. Give each listed org another admin, then call
 * deleteAccount again.
 */
export class SoleOrgAdminError extends AccountsError {
  declare readonly code: "sole_org_admin";
  readonly orgs: readonly string[];
  constructor(status: number, message: string, orgs: readonly string[], retryAfterSeconds?: number) {
    super("sole_org_admin", status, message, retryAfterSeconds);
    this.name = "SoleOrgAdminError";
    this.orgs = [...orgs];
  }
}

/**
 * Why a car stops the account's deletion (CarsActiveError.reasons):
 * - `controls`: the person controls it (their opening opens its final era): delete or sell it;
 * - `holds_custody`: the account's sub-org holds the key that still controls it (a sale that
 *   never rotated custody to the buyer, or the person's own revoke_since): deleting the sub-org
 *   would leave the car with no key; delete it, or have its custody rotated, first;
 * - `unconfirmed`: the directory does not know it yet (a mirror lags a fresh car by a few
 *   seconds): retry shortly. One that stays unknown was never finished: finishCar, then delete it.
 */
export type ActiveCarReason = "controls" | "holds_custody" | "unconfirmed";

/**
 * deleteAccount (or resumeDelete) refused before signing or stamping anything: a car is still
 * live, and deleting the account's sub-org destroys the custody keys that are each car's only
 * rotation keys, so nobody could delete, sell or revoke it again. `cars` lists the blocking cars'
 * DIDs and `reasons` why each blocks (ActiveCarReason). Deal with each, then call again.
 * Deleted cars, and cars sold with their custody rotated to the buyer, do not block.
 */
export class CarsActiveError extends AccountSdkError {
  declare readonly code: "cars_active";
  readonly cars: readonly string[];
  readonly reasons: Readonly<Record<string, ActiveCarReason>>;
  constructor(reasons: Readonly<Record<string, ActiveCarReason>>) {
    const cars = Object.keys(reasons);
    const list = cars.map((c) => `${c} (${reasons[c]})`).join(", ");
    const retry = Object.values(reasons).includes("unconfirmed")
      ? "; retry shortly for an unconfirmed car the directory does not show yet"
      : "";
    super(
      "cars_active",
      `the account still holds ${cars.length} live car${cars.length === 1 ? "" : "s"}: ${list}; delete them (or have their custody rotated) first${retry}`
    );
    this.name = "CarsActiveError";
    this.cars = cars;
    this.reasons = { ...reasons };
  }
}

export type UsageErrorCode =
  | "scope_missing"
  | "audience_empty"
  | "session_required"
  | "rpc_url_missing"
  | "chain_mismatch"
  | "dpop_key_invalid"
  | "key_pair_invalid"
  | "last_passkey"
  | "address_invalid"
  | "timeout_invalid"
  | "ability_not_grantable"
  | "abilities_empty"
  | "validity_invalid"
  | "path_segment_invalid"
  | "did_invalid"
  | "uri_invalid"
  | "uri_foreign"
  | "car_unknown"
  | "client_is_grantee"
  | "self_share"
  | "self_move"
  | "self_transfer"
  | "transfer_code_invalid"
  | "transfer_car_mismatch"
  | "transfer_stale"
  | "buyer_unavailable"
  | "not_yet"
  | "token_invalid"
  | "jkt_invalid"
  | "device_key_invalid"
  | "language_invalid"
  | "car_deleted"
  | "car_not_controlled"
  | "cars_required";

/** The SDK was called in a way it refuses: a missing scope or config, a misbehaving DpopKey, or a guarded action. */
export class UsageError extends AccountSdkError {
  declare readonly code: UsageErrorCode;
  constructor(code: UsageErrorCode, message: string) {
    super(code, message);
    this.name = "UsageError";
  }
}

export type TurnkeyErrorCode =
  | "no_signature"
  | "signature_invalid"
  | "public_key_missing"
  | "public_key_mismatch"
  | "wallet_missing"
  | "wallet_ambiguous"
  | "no_authenticator_id"
  | "sub_org_mismatch"
  | "org_sub_org"
  | "encryption_target_invalid"
  | "stamp_login_failed";

/**
 * Turnkey answered, but not with what the SDK needs (no signature, a key that does not
 * match, an ambiguous wallet, a sub-org that does not hold the wallet: `sub_org_mismatch`,
 * a passkey that loginWithPasskey found is an org's, not a person's: `org_sub_org`, or an
 * emailed or texted code's encryption target that Turnkey's enclave did not sign: `encryption_target_invalid`, or
 * a passkey STAMP_LOGIN that failed or returned no session: `stamp_login_failed`, with `status` when
 * Turnkey answered).
 */
export class TurnkeyError extends AccountSdkError {
  declare readonly code: TurnkeyErrorCode;
  /** The HTTP status of Turnkey's answer when there was one (`stamp_login_failed`): 4xx an unknown passkey or bad request, 5xx an outage. */
  readonly status?: number;
  constructor(code: TurnkeyErrorCode, message: string, options?: { cause?: unknown; status?: number }) {
    super(code, message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TurnkeyError";
    if (options?.status !== undefined) this.status = options.status;
  }
}

/** The wallet signer failed or was cancelled while signing a UserOp. Never retried on another provider. */
export class SignerError extends AccountSdkError {
  constructor(cause: unknown) {
    super("signer_failed", `wallet signer failed: ${describe(cause)}`, {
      cause,
    });
    this.name = "SignerError";
  }
}

/** The UserOp was submitted (the bundler returned a hash) but did not confirm. Never resubmitted. */
export class UserOperationPendingError extends AccountSdkError {
  readonly userOpHash: `0x${string}`;
  readonly provider: string;
  constructor(userOpHash: `0x${string}`, provider: string, cause: unknown) {
    super(
      "user_operation_pending",
      `UserOp ${userOpHash} submitted via ${provider} but not confirmed: ${describe(cause)}`,
      { cause }
    );
    this.name = "UserOperationPendingError";
    this.userOpHash = userOpHash;
    this.provider = provider;
  }
}

/**
 * The signed UserOp's send got no definite answer (anything but a JSON-RPC refusal or an
 * HTTP 4xx: a timeout, a network error, an unreadable body, HTTP 5xx, JSON-RPC -32603),
 * and one eth_getUserOperationByHash on the same provider did not return it. That lookup
 * can come back empty even when the provider accepted the op: it may still be in flight,
 * or the bundler may only index included ops. So the op may still land. Before sending
 * again, poll for `userOpHash` (eth_getUserOperationReceipt) or watch the account's
 * EntryPoint nonce: once `EntryPoint.getNonce(sender, nonce >> 64n)` is past `nonce`, an
 * op with this nonce was included. The SDK never tries the next provider after this.
 */
export class UserOperationUnknownError extends AccountSdkError {
  readonly userOpHash: `0x${string}`;
  readonly provider: string;
  /** The op's full EntryPoint nonce (key in the high 192 bits, sequence in the low 64). */
  readonly nonce: bigint;
  constructor(userOpHash: `0x${string}`, provider: string, nonce: bigint, cause: unknown) {
    super(
      "user_operation_unknown",
      `UserOp ${userOpHash} (nonce ${nonce}) sent via ${provider} with an unknown outcome: ${brief(cause)}`,
      { cause }
    );
    this.name = "UserOperationUnknownError";
    this.userOpHash = userOpHash;
    this.provider = provider;
    this.nonce = nonce;
  }
}

/** The UserOp was included on chain and reverted. Final: never resubmitted. */
export class UserOperationRevertedError extends AccountSdkError {
  readonly userOpHash: `0x${string}`;
  readonly provider: string;
  readonly reason: string | undefined;
  constructor(userOpHash: `0x${string}`, provider: string, reason: string | undefined) {
    super("user_operation_reverted", `UserOp ${userOpHash} via ${provider} reverted: ${reason ?? "unknown reason"}`);
    this.name = "UserOperationRevertedError";
    this.userOpHash = userOpHash;
    this.provider = provider;
    this.reason = reason;
  }
}

/**
 * The gas proxy's sponsorship was unusable: no non-zero paymaster (the UserOp would be
 * unsponsored and pay its own gas) or a paymaster outside cfg.allowedPaymasters. Nothing
 * was signed; the SDK moves on to the next provider.
 */
export class SponsorshipError extends AccountSdkError {
  readonly provider: string;
  constructor(code: "not_sponsored" | "paymaster_not_allowed", provider: string, message: string) {
    super(code, `${provider}: ${message}`);
    this.name = "SponsorshipError";
    this.provider = provider;
  }
}

export type GasProxyErrorCode = "proxy_unauthorized" | "proxy_forbidden" | "proxy_rate_limited";

/**
 * The gas proxy refused the request for this session or DID (HTTP 401, 403 or 429), which
 * every other provider would do too, so the SDK does not try the next one. Nothing was
 * signed. For 429, `retryAfterSeconds` is the proxy's Retry-After when it was an integer.
 */
export class GasProxyError extends AccountSdkError {
  declare readonly code: GasProxyErrorCode;
  readonly status: 401 | 403 | 429;
  readonly provider: string;
  readonly retryAfterSeconds?: number;
  constructor(status: 401 | 403 | 429, provider: string, retryAfterSeconds?: number, options?: { cause?: unknown }) {
    super(
      status === 401 ? "proxy_unauthorized" : status === 403 ? "proxy_forbidden" : "proxy_rate_limited",
      `gas proxy (${provider}) answered HTTP ${status}${
        retryAfterSeconds === undefined ? "" : `; retry after ${retryAfterSeconds}s`
      }`,
      options
    );
    this.name = "GasProxyError";
    this.status = status;
    this.provider = provider;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** One line per failed provider: its error's name and short message, with URLs (RPC keys live there) redacted. */
function brief(cause: unknown): string {
  const e = cause as {
    name?: unknown;
    shortMessage?: unknown;
    status?: unknown;
  } | null;
  const base = typeof e?.shortMessage === "string" ? e.shortMessage : describe(cause).split("\n")[0]!;
  const text = typeof e?.status === "number" ? `${base} (HTTP ${e.status})` : base;
  const name = cause instanceof Error && typeof e?.name === "string" ? `${e.name}: ` : "";
  return `${name}${text}`.replace(/https?:\/\/\S+/g, "<url>").slice(0, 200);
}

/**
 * No gas provider took the UserOp: each attempt failed before its send, or its provider
 * refused the send (a JSON-RPC error other than -32603, or an HTTP 4xx). `errors` holds
 * one error per provider, in order, untouched. The message lists `provider: <error name
 * and short message>` with URLs redacted, so it is safe to log. Every attempt of the call
 * signed the same nonce, so at most one of them can have been included; if a refusal was
 * wrong (its bundler took the op after all), the later attempts were refused for that
 * used nonce. Before sending the same calls again, check the account's EntryPoint nonce.
 */
export class ProvidersExhaustedError extends AccountSdkError {
  readonly errors: unknown[];
  constructor(errors: unknown[], providers: string[] = []) {
    super(
      "providers_exhausted",
      `all gas providers failed: ${errors
        .map((e, i) => `${providers[i] ?? `provider ${i + 1}`}: ${brief(e)}`)
        .join("; ")}`
    );
    this.name = "ProvidersExhaustedError";
    this.errors = errors;
  }
}
