import { type TSignedRequest, TurnkeyClient } from "@turnkey/http";

import { normalizeUrl, type SdkConfig, send, unboundFetch } from "../config.js";
import { AccountsError, TurnkeyError, UsageError } from "../errors.js";
import { type EmailCodeProof, signRawP256, verificationTokenClaims } from "./otp.js";
import { accountsJson, isObject } from "./response.js";

/**
 * Accounts' v2 endpoints that need no DID (accounts `src/models/v2/accounts.d.ts` is the
 * source of truth for these shapes). Every call after sign-up is authenticated by the Turnkey
 * session JWT that loginWithEmail, signUpWithEmail and loginWithPasskeySession return,
 * sent as `Authorization: Bearer <session>`. These are separate from the DID-era functions
 * (getMe, createAccount, deleteAccount, recordSignIn), which authenticate with a dauth/DPoP
 * Session and keep their signatures; the functions here are named apart from them.
 */

export type SupportedChain = "POLYGON" | "ETHEREUM" | "BASE";

/** The token key's signature over Turnkey's sign-up message (accounts' SignupSignature). */
export interface SignupSignature {
  /** The verification token's public_key. */
  publicKey: string;
  scheme: "CLIENT_SIGNATURE_SCHEME_API_P256";
  /** buildSignupSignatureMessage's JSON. */
  message: string;
  /** signRawP256(message) with the token's key: r||s, 128 hex digits. */
  signature: string;
}

/** accounts' CreateAccountRequest: the body of POST /api/v2/accounts. */
export interface CreateAccountRequest {
  email: string;
  proof: { codeId: string; verificationToken: string };
  sessionPublicKey: string;
  clientSignature: EmailCodeProof["clientSignature"];
  signupSignature: SignupSignature;
  passkey?: SignupPasskey;
  smartAccount?: { chain: SupportedChain };
}

/** A WebAuthn registration, byte for byte as the sign-up signature and Turnkey get it. */
export interface SignupPasskey {
  challenge: string;
  attestation: {
    credentialId: string;
    clientDataJson: string;
    attestationObject: string;
    transports: string[];
  };
}

/** accounts' AccountView with `did: string | null` (no account has a DID in these endpoints). */
export interface SessionAccountView {
  did: string | null;
  email: string;
  emailVerified: boolean;
  subOrganizationId: string;
  walletAddress: string;
  smartAccount: { address: string; chain: SupportedChain } | null;
}

/** accounts' CreateAccountResponse. `smartAccount` is null after a failed deploy: retry with deployWallet. */
export interface CreateAccountResponse {
  account: SessionAccountView;
  /** The first session (Turnkey's session JWT). */
  session?: string;
}

/** accounts' MeResponse: GET /api/v2/me and what the /me writes answer. */
export interface MeResponse extends SessionAccountView {
  hasPasskey: boolean;
  credentialIds: string[];
  /** Whether a texted code signs in to the account. */
  hasPhone: boolean;
  /**
   * The account's confirmed number (E.164) and when it was confirmed (ISO 8601), or null. It is
   * the person's phone number: don't log this answer.
   */
  phone: { number: string; verifiedAt: string } | null;
}

/** A request the client stamped for Turnkey, which accounts forwards as given (accounts' StampedRequest). */
export interface StampedRequest {
  url: string;
  body: string;
  stamp: { stampHeaderName: string; stampHeaderValue: string };
}

/** accounts' MePasskeysRequest. Omit `signedAuthenticatorRemoval` when nothing is removed. */
export interface MePasskeysRequest {
  /** An ACTIVITY_TYPE_CREATE_AUTHENTICATORS_V2 adding exactly one passkey. */
  signedCreateAuthenticatorsRequest: StampedRequest;
  /** An ACTIVITY_TYPE_DELETE_AUTHENTICATORS of the old passkeys: with it the new one replaces them (recovery). */
  signedAuthenticatorRemoval?: StampedRequest;
}

/** accounts' MeSignInRequest. */
export interface MeSignInRequest {
  /** base64url (no padding) of 16 to 48 random bytes the app keeps for this browser. */
  deviceKey: string;
  language?: "en" | "es" | "ja";
}

/** What signUpWithEmail takes: the proven code, and what the account starts with. */
export interface SignUpWithEmailArgs {
  email: string;
  codeId: string;
  /** proveEmailCode's answer. The token's key is the session key, and signs the sign-up message. */
  proof: EmailCodeProof;
  passkey?: SignupPasskey;
  smartAccount?: { chain: SupportedChain };
}

/** A Turnkey stamper (`@turnkey/http`'s TStamper): a passkey stamper for loginWithPasskeySession. */
export type PasskeyStamper = ConstructorParameters<typeof TurnkeyClient>[1];

/** Passkey sessions last as long as email ones (accounts' OTP_SESSION_TTL_S, 30 min). */
const PASSKEY_SESSION_TTL_S = String(30 * 60);

const PASSKEY_AUTHENTICATOR_NAME = "DIMO PASSKEY";

/**
 * The message the sign-up signature signs, exactly what `@turnkey/core`'s
 * getClientSignatureMessageForSignup({ verificationToken, email, apiKeys: [], authenticators,
 * oauthProviders: [] }).message is, for the root user accounts submits:
 * `{"signupV2":{"apiKeys":[],"authenticators":[<passkey>],"oauthProviders":[],"email":<email>},"tokenId":<token id>,"type":"USAGE_TYPE_SIGNUP"}`.
 * The email is trimmed and lowercased. `authenticators` is [] without a passkey, else
 * `[{authenticatorName:"DIMO PASSKEY",challenge,attestation:{credentialId,clientDataJson,attestationObject,transports}}]`
 * with the passkey's values as given. The token payload is read as proper base64url (core's
 * atob throws on - and _). A token without `id` and `public_key` is UsageError `token_invalid`.
 */
export function buildSignupSignatureMessage(verificationToken: string, email: string, passkey?: SignupPasskey): string {
  const claims = verificationTokenClaims(verificationToken);
  const authenticators = passkey
    ? [
        {
          authenticatorName: PASSKEY_AUTHENTICATOR_NAME,
          challenge: passkey.challenge,
          attestation: {
            credentialId: passkey.attestation.credentialId,
            clientDataJson: passkey.attestation.clientDataJson,
            attestationObject: passkey.attestation.attestationObject,
            transports: passkey.attestation.transports,
          },
        },
      ]
    : [];
  return JSON.stringify({
    signupV2: { apiKeys: [], authenticators, oauthProviders: [], email: email.trim().toLowerCase() },
    tokenId: claims.id,
    type: "USAGE_TYPE_SIGNUP",
  });
}

const isAddress = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

const isChain = (v: unknown): boolean => v === "POLYGON" || v === "ETHEREUM" || v === "BASE";

const isAccountView = (b: unknown): boolean =>
  isObject(b) &&
  (b.did === null || typeof b.did === "string") &&
  typeof b.email === "string" &&
  typeof b.emailVerified === "boolean" &&
  typeof b.subOrganizationId === "string" &&
  isAddress(b.walletAddress) &&
  (b.smartAccount === null ||
    (isObject(b.smartAccount) && isAddress(b.smartAccount.address) && isChain(b.smartAccount.chain)));

const isMeResponse = (b: Record<string, unknown>): boolean =>
  isAccountView(b) &&
  typeof b.hasPasskey === "boolean" &&
  typeof b.hasPhone === "boolean" &&
  Array.isArray(b.credentialIds) &&
  b.credentialIds.every((c) => typeof c === "string") &&
  (b.phone === undefined ||
    b.phone === null ||
    (isObject(b.phone) && typeof b.phone.number === "string" && typeof b.phone.verifiedAt === "string"));

/** A MeResponse. An accounts that doesn't know phone numbers yet sends no `phone`: that is null. */
export async function readMe(res: Response, clean?: (text: string) => string): Promise<MeResponse> {
  const me = await accountsJson<Omit<MeResponse, "phone"> & Partial<Pick<MeResponse, "phone">>>(
    res,
    isMeResponse,
    clean
  );
  return { ...me, phone: me.phone ?? null };
}

const isCreateAccountResponse = (b: Record<string, unknown>): boolean =>
  isAccountView(b.account) && (b.session === undefined || typeof b.session === "string");

/** The v2 route `path` on accounts. */
export const url = (cfg: SdkConfig, path: string): string => `${normalizeUrl(cfg.accountsUrl)}/api/v2${path}`;

export function bearer(session: string): Record<string, string> {
  if (typeof session !== "string" || session === "") {
    throw new UsageError("session_required", "a Turnkey session JWT is required");
  }
  return { authorization: `Bearer ${session}` };
}

/** One accounts call with the session as Bearer; `body` is sent as JSON when given. */
export function call(cfg: SdkConfig, session: string, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = bearer(session);
  if (body !== undefined) headers["content-type"] = "application/json";
  return send(unboundFetch(cfg), "accounts", url(cfg, path), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function expectNoContent(res: Response): Promise<void> {
  if (!res.ok) throw await AccountsError.fromResponse(res);
}

/**
 * Create an account (POST /api/v2/accounts) from a proven email code (proveEmailCode, the
 * same proof loginWithEmail uses; call it after NoAccountError). The SDK signs Turnkey's
 * sign-up message (buildSignupSignatureMessage) with the token's key beside the login
 * `clientSignature`, which can't be reused for it. With `passkey` it becomes a root
 * authenticator of the new account; with `smartAccount` accounts deploys it. Answers 201
 * with the account and its first `session`. `smartAccount` is null when the deploy failed:
 * retry with deployWallet, on the chain asked for here. 409 `conflict` means the account
 * exists: sign in instead.
 */
export async function signUpWithEmail(cfg: SdkConfig, args: SignUpWithEmailArgs): Promise<CreateAccountResponse> {
  const { proof, passkey, smartAccount } = args;
  const claims = verificationTokenClaims(proof.verificationToken);
  const message = buildSignupSignatureMessage(proof.verificationToken, args.email, passkey);
  const body: CreateAccountRequest = {
    email: args.email,
    proof: { codeId: args.codeId, verificationToken: proof.verificationToken },
    sessionPublicKey: proof.sessionKey.publicKey,
    clientSignature: proof.clientSignature,
    signupSignature: {
      publicKey: claims.public_key,
      scheme: "CLIENT_SIGNATURE_SCHEME_API_P256",
      message,
      signature: signRawP256(message, proof.sessionKey.privateKey),
    },
    ...(passkey ? { passkey } : {}),
    ...(smartAccount ? { smartAccount: { chain: smartAccount.chain } } : {}),
  };
  const res = await send(unboundFetch(cfg), "accounts", url(cfg, "/accounts"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return accountsJson<CreateAccountResponse>(res, isCreateAccountResponse);
}

/** GET /api/v2/me: the signed-in account, with what a sign-in screen needs. 401 `unauthenticated` for a bad or expired session. */
export async function getMeWithSession(cfg: SdkConfig, session: string): Promise<MeResponse> {
  return readMe(await call(cfg, session, "GET", "/me"));
}

/**
 * POST /api/v2/me/passkeys: forward the stamped CREATE_AUTHENTICATORS_V2 (and, for recovery,
 * the DELETE_AUTHENTICATORS of the old passkeys). `signedAuthenticatorRemoval` is left out of
 * the body when absent or null: accounts refuses an explicit null.
 */
export async function addPasskeys(cfg: SdkConfig, session: string, req: MePasskeysRequest): Promise<MeResponse> {
  const body: MePasskeysRequest = {
    signedCreateAuthenticatorsRequest: req.signedCreateAuthenticatorsRequest,
    ...(req.signedAuthenticatorRemoval != null ? { signedAuthenticatorRemoval: req.signedAuthenticatorRemoval } : {}),
  };
  return readMe(await call(cfg, session, "POST", "/me/passkeys", body));
}

/**
 * POST /api/v2/me/deploy: deploy the account's smart account (Polygon when `chain` is
 * omitted; an account already deployed answers with its own). 409 `conflict` while another
 * deploy runs (see retryAfterSeconds). Pass the chain the account signed up on after a
 * sign-up that answered `smartAccount: null`.
 */
export async function deployWallet(cfg: SdkConfig, session: string, chain?: SupportedChain): Promise<MeResponse> {
  return readMe(await call(cfg, session, "POST", "/me/deploy", chain === undefined ? {} : { chain }));
}

/**
 * DELETE /api/v2/me with the DELETE_SUB_ORGANIZATION request the account's root user stamped
 * (wallets exported first, or `deleteWithoutExport`). Resolves on 204.
 */
export async function deleteAccountWithSession(
  cfg: SdkConfig,
  session: string,
  signedDelete: StampedRequest
): Promise<void> {
  await expectNoContent(
    await call(cfg, session, "DELETE", "/me", { signedDeleteSubOrganizationRequest: signedDelete })
  );
}

/**
 * POST /api/v2/me/sign-ins: tell accounts a browser signed in, so it can email a notice for
 * a new one. Call it after an emailed code, a passkey or a sign-up. After a texted code accounts
 * sends the notice itself: pass `deviceKey` to the login instead. Resolves on 204, whether or not
 * a notice goes out.
 */
export async function recordSignInWithSession(cfg: SdkConfig, session: string, req: MeSignInRequest): Promise<void> {
  const body: MeSignInRequest = {
    deviceKey: req.deviceKey,
    ...(req.language !== undefined ? { language: req.language } : {}),
  };
  await expectNoContent(await call(cfg, session, "POST", "/me/sign-ins", body));
}

/**
 * Passkey sign-in, Turnkey's way: ACTIVITY_TYPE_STAMP_LOGIN stamped by the passkey against
 * the PARENT organization (`cfg.turnkeyParentOrgId`), registering `sessionPublicKey` as a
 * short-lived API key of the passkey's user. Like KernelSigner's STAMP_LOGIN, but against the parent org and with an explicit 30 minute expiry (as email sessions; at or under accounts' SESSION_KEY_CEILING_S). The caller keeps
 * the private key and stamps with it; `session` is the JWT for the /me calls. The stamp is
 * made once by `passkeyStamper` (e.g. `@turnkey/react-native-passkey-stamper`'s or
 * `@turnkey/webauthn-stamper`'s) and sent with cfg.fetchImpl to cfg.turnkeyApiBaseUrl
 * (default https://api.turnkey.com). No accounts call is made.
 */
export async function loginWithPasskeySession(
  cfg: SdkConfig,
  passkeyStamper: PasskeyStamper,
  sessionPublicKey: string
): Promise<{ session: string }> {
  const client = new TurnkeyClient(
    { baseUrl: normalizeUrl(cfg.turnkeyApiBaseUrl ?? "https://api.turnkey.com") },
    passkeyStamper
  );
  const signed: TSignedRequest = await client.stampStampLogin({
    type: "ACTIVITY_TYPE_STAMP_LOGIN",
    timestampMs: Date.now().toString(),
    organizationId: cfg.turnkeyParentOrgId,
    parameters: { publicKey: sessionPublicKey, expirationSeconds: PASSKEY_SESSION_TTL_S, invalidateExisting: false },
  });
  const res = await send(unboundFetch(cfg), "turnkey", signed.url, {
    method: "POST",
    headers: { [signed.stamp.stampHeaderName]: signed.stamp.stampHeaderValue, "content-type": "application/json" },
    body: signed.body,
  });
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const message = isObject(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
    throw new TurnkeyError("stamp_login_failed", `Turnkey STAMP_LOGIN failed: ${message}`, { status: res.status });
  }
  const activity = isObject(body) && isObject(body.activity) ? body.activity : undefined;
  const result = activity && isObject(activity.result) ? activity.result : undefined;
  const login = result && isObject(result.stampLoginResult) ? result.stampLoginResult : undefined;
  if (!login || typeof login.session !== "string" || login.session === "") {
    throw new TurnkeyError("stamp_login_failed", "Turnkey STAMP_LOGIN returned no session");
  }
  return { session: login.session };
}
