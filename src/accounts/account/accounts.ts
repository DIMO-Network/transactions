import { authedFetch } from "../auth/fetch.js";
import { requireScopes } from "../auth/scopes.js";
import type { Session } from "../auth/signin.js";
import { normalizeUrl, type SdkConfig, send, unboundFetch } from "../config.js";
import { SIGNUP_POP_MESSAGE, verifyOpSignature } from "../core/index.js";
import { AccountsError, LinkRequiredError, PolicyError, UsageError } from "../errors.js";
import type { Signer } from "../signers/types.js";
import { proveEmailCode, type SessionKeyPair } from "./otp.js";
import type { PasskeyAttestation, PasskeyTransport } from "./passkeys.js";
import { accountsJson, isObject } from "./response.js";
import type { MeSignInRequest } from "./session-account.js";

/** accounts' SupportedChains enum (src/models/enums.ts). */
export type AccountChain = "POLYGON" | "ETHEREUM" | "BASE";

/** accounts' AccountView (src/services/v2/signup.service.ts). */
export interface AccountView {
  did: string;
  email: string;
  emailVerified: boolean;
  subOrganizationId: string;
  walletAddress: string;
  smartAccount: { address: string; chain: AccountChain } | null;
}

/**
 * The attestation POST /accounts accepts. The server's transport list
 * (accounts src/models/v2/validations.ts, TRANSPORTS) is the source of truth for it and
 * today lacks AUTHENTICATOR_TRANSPORT_SMART_CARD, which addPasskey (straight to Turnkey)
 * still takes: sending it here is a 400. Keep this union equal to the server's list.
 */
export type CreateAccountPasskeyAttestation = Omit<PasskeyAttestation, "transports"> & {
  transports: Array<Exclude<PasskeyTransport, "AUTHENTICATOR_TRANSPORT_SMART_CARD">>;
};

export interface CreateAccountInput {
  email: string;
  /**
   * An email code (requestEmailCode's `codeId` and `encryptionTarget`, and the code the person
   * typed) or a Google/Apple id token. The code is sealed on the device and traded at
   * POST /api/v2/email-codes/verify for a verification token, as loginWithEmail does; only the
   * token and a client signature reach POST /api/v2/accounts.
   */
  proof?: { codeId: string; code: string; encryptionTarget: string } | { idToken: string };
  /**
   * A code proof only: the key pair the code is sealed with and the account's first Turnkey
   * session will be. Defaults to a fresh P-256 pair. Ignored with an id token.
   */
  sessionKey?: SessionKeyPair;
  passkey?: {
    challenge: string;
    attestation: CreateAccountPasskeyAttestation;
  };
  /**
   * The device signing key. The SDK signs the signup proof of possession with it and sends
   * `{ didKey, proof }`.
   */
  signingKey?: Signer;
  smartAccount?: { chain: AccountChain; coSigner?: string };
}

export interface CreateAccountResult {
  account: AccountView;
  /**
   * A code proof only, when accounts made the first session: OTP_LOGIN_V2's session JWT.
   * `sessionKey` is then an expiring API key of the account's Turnkey user (see EmailLoginResult).
   */
  session?: string;
  /** The key pair `session` is for. Present exactly when `session` is. */
  sessionKey?: SessionKeyPair;
}

const accountsBase = (cfg: SdkConfig): string => `${normalizeUrl(cfg.accountsUrl)}/api/v2`;

/** The AccountView fields the SDK relies on. */
export const isAccountView = (v: unknown): boolean =>
  isObject(v) && typeof v.did === "string" && typeof v.email === "string" && typeof v.walletAddress === "string";

/**
 * POST /api/v2/accounts (public, no auth). With a `signingKey` Signer the SDK builds
 * `{ didKey, proof }`: the proof is the Signer's signature over
 * utf8(SIGNUP_POP_MESSAGE(email.trim().toLowerCase(), didKey)), checked locally with
 * verifyOpSignature before anything is sent (PolicyError `proof_invalid`, nothing sent).
 * With a code proof the SDK then seals the code with the session key, trades it at
 * POST /api/v2/email-codes/verify for a verification token (a wrong code is that route's 401,
 * and no account is made), and sends `proof: { codeId, verificationToken }`,
 * `sessionPublicKey` and a `clientSignature` over buildLoginSignatureMessage, from which
 * accounts makes the first session (`session`, for `sessionKey`). The code itself is never
 * sent. A repeat call verifies the code again, which fails once the code has been used: if
 * the answer to POST /accounts is lost, request a new code before calling again.
 * 409 is AccountsError `conflict` (a signup in progress or with different parameters), or
 * LinkRequiredError `link_required` (an existing v1 account for this email that signup
 * can't take over: log in with its v1 passkey and claimDid instead); other failures are
 * AccountsError with the server's code.
 */
export async function createAccount(cfg: SdkConfig, input: CreateAccountInput): Promise<CreateAccountResult> {
  const { signingKey, sessionKey: givenSessionKey, proof, ...rest } = input;
  const body: Record<string, unknown> = { ...rest };
  if (signingKey) {
    const message = new TextEncoder().encode(SIGNUP_POP_MESSAGE(input.email.trim().toLowerCase(), signingKey.didKey));
    // Signs, then verifies the signature against the key: a bad Signer throws.
    const proof = await signProof(signingKey, message);
    body.signingKey = { didKey: signingKey.didKey, proof };
  }
  let sessionKey: SessionKeyPair | undefined;
  if (proof && "code" in proof) {
    const p = await proveEmailCode(cfg, {
      email: input.email,
      codeId: proof.codeId,
      code: proof.code,
      encryptionTarget: proof.encryptionTarget,
      ...(givenSessionKey ? { sessionKey: givenSessionKey } : {}),
    });
    sessionKey = p.sessionKey;
    body.proof = { codeId: proof.codeId, verificationToken: p.verificationToken };
    body.sessionPublicKey = p.sessionKey.publicKey;
    body.clientSignature = p.clientSignature;
  } else if (proof) {
    body.proof = proof;
  }
  const res = await send(unboundFetch(cfg), "accounts", `${accountsBase(cfg)}/accounts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    const err = await AccountsError.fromResponse(res);
    if (err.code === "link_required") {
      throw new LinkRequiredError(err.status, err.message.replace(/^link_required: /, ""), err.retryAfterSeconds);
    }
    throw err;
  }
  const out = await accountsJson<{
    account: AccountView;
    session?: unknown;
  }>(res, (b) => isAccountView(b.account));
  return {
    account: out.account,
    ...(typeof out.session === "string" ? { session: out.session, ...(sessionKey ? { sessionKey } : {}) } : {}),
  };
}

/** Sign `message` with `key` and check the signature verifies under its did:key. */
async function signProof(key: Signer, message: Uint8Array): Promise<string> {
  const sig = await key.sign(message);
  if (!verifyOpSignature(message, sig, key.didKey)) {
    throw new PolicyError("proof_invalid", `key ${key.didKey} failed proof of possession`);
  }
  return sig;
}

/**
 * GET /api/v2/me (scope `read`). Returns the account, or null when accounts answers 404
 * `not_found`. Fails before any request when the session lacks `read`.
 */
export async function getMe(cfg: SdkConfig, args: { session: Session }): Promise<AccountView | null> {
  const { session } = args;
  requireScopes(session, ["read"], "reading the account");
  const res = await authedFetch(cfg, session)(`${accountsBase(cfg)}/me`);
  if (!res.ok) {
    const err = await AccountsError.fromResponse(res);
    if (res.status === 404 && err.code === "not_found") return null;
    throw err;
  }
  return accountsJson<AccountView>(res, isAccountView);
}

/** A device key as accounts takes it: base64url without padding, 22 to 64 characters (16 to 48 bytes). */
const DEVICE_KEY_RE = /^[A-Za-z0-9_-]{22,64}$/;
const LANGUAGES: readonly string[] = ["en", "es", "ja"];

/**
 * POST /api/v2/me/sign-ins (scope `write`): tell accounts the DID's account signed in on a
 * browser, so it can email a notice for a new one. The body is the session route's
 * (MeSignInRequest), `{ deviceKey, language? }` and nothing else: `deviceKey` is base64url
 * (no padding) of 16 to 48 random bytes the app keeps for this browser, and `language`
 * ("en", "es" or "ja") is the notice's. Either one malformed is UsageError
 * `device_key_invalid` or `language_invalid`, with nothing sent. Resolves on 204, whether
 * or not a notice goes out. A DID no account has is AccountsError 404 `not_found`; other
 * failures are AccountsError with the server's code.
 */
export async function recordSignIn(cfg: SdkConfig, args: { session: Session } & MeSignInRequest): Promise<void> {
  const { session, deviceKey, language } = args;
  requireScopes(session, ["write"], "recording a sign-in");
  if (typeof deviceKey !== "string" || !DEVICE_KEY_RE.test(deviceKey)) {
    throw new UsageError("device_key_invalid", "deviceKey must be base64url (no padding) of 16 to 48 bytes");
  }
  if (language !== undefined && !LANGUAGES.includes(language)) {
    throw new UsageError("language_invalid", `language must be one of ${LANGUAGES.join(", ")}`);
  }
  const body: MeSignInRequest = { deviceKey, ...(language !== undefined ? { language } : {}) };
  const res = await authedFetch(cfg, session)(`${accountsBase(cfg)}/me/sign-ins`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await AccountsError.fromResponse(res);
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * GET /api/v2/accounts/by-wallet/{address} (public). Returns the account's DID, or null
 * when accounts has no account with a DID for this wallet (404). `address` must be 0x plus
 * 40 hex digits (UsageError `address_invalid` otherwise, nothing sent).
 */
export async function lookupByWallet(cfg: SdkConfig, args: { address: string }): Promise<string | null> {
  const { address } = args;
  if (!ADDRESS_RE.test(address)) {
    throw new UsageError("address_invalid", "address must be 0x followed by 40 hex digits");
  }
  const res = await send(unboundFetch(cfg), "accounts", `${accountsBase(cfg)}/accounts/by-wallet/${address}`);
  if (!res.ok) {
    const err = await AccountsError.fromResponse(res);
    if (res.status === 404 && err.code === "not_found") return null;
    throw err;
  }
  const { did } = await accountsJson<{ did: string }>(res, (b) => typeof b.did === "string");
  return did;
}
