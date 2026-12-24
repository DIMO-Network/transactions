import type { TurnkeyClient } from "@turnkey/http";

import { type SdkConfig, send, unboundFetch } from "../config.js";
import { AccountsError, NoPhoneAccountError } from "../errors.js";
import { type EmailLoginResult, isEmailLoginResult } from "./login.js";
import { type ClientSignature, proveCode, type SessionKeyPair } from "./otp.js";
import { accountsJson } from "./response.js";
import { bearer, call, type MeResponse, readMe, type StampedRequest, url } from "./session-account.js";

/**
 * Signing in with a texted code, and the number on an account. Phone numbers are E.164
 * (`+12125550123`, as toUsPhone writes a typed one). Whatever accounts answers, an error made
 * from it carries no US or Canada number, and not the code, the verification token or the
 * session of the call.
 */

/** What accounts allows now, for the app to show or hide its phone links and offers. */
export interface PhoneCodeStatus {
  /** `staff`: only the numbers accounts lists can sign in. */
  signIn: "off" | "staff" | "on";
  /** Whether to offer signed-in people to add a number. */
  offers: boolean;
  /** The country the request came from (ISO 3166 alpha-2), when accounts knows it. */
  country: string | null;
}

/**
 * A number proven by its texted code: good for 10 minutes, for loginWithPhone or attachPhone.
 * It holds the number, a token and a private key: keep it in memory, never in a log, an
 * analytics event or a route's params.
 */
export interface PhoneCodeProof {
  phone: string;
  codeId: string;
  verificationToken: string;
  /** The key the code was sealed with, and the session's. Sign in by email with the same one. */
  sessionKey: SessionKeyPair;
  clientSignature: ClientSignature;
}

// Anything shaped like a US or Canada number, however it is spaced: accounts can name one the
// caller doesn't know. The digit runs must end where the number does, so longer ones (a time in
// milliseconds) stay. No lookbehind for the start: Safari before 16.4 can't parse one.
const GAP = "[\\s()./\\u2010-\\u2015-]{0,4}";
const US_NUMBER = new RegExp(`(^|\\D)(?:\\+?1${GAP})?\\(?[2-9]\\d{2}${GAP}\\d{3}${GAP}\\d{4}(?!\\d)`, "g");

/** Takes `secrets`, and any US or Canada number, out of what accounts wrote (AccountsError.fromResponse). */
const without =
  (...secrets: (string | undefined)[]) =>
  (text: string): string =>
    secrets
      .reduce<string>((t, secret) => (secret ? t.split(secret).join("[removed]") : t), text)
      .replace(US_NUMBER, "$1[removed]");

/** GET /api/v2/phone-codes. It needs no session. */
export async function getPhoneCodeStatus(cfg: SdkConfig): Promise<PhoneCodeStatus> {
  const res = await send(unboundFetch(cfg), "accounts", url(cfg, "/phone-codes"));
  const { signIn, offers, country } = await accountsJson<PhoneCodeStatus>(
    res,
    (b) =>
      (b.signIn === "off" || b.signIn === "staff" || b.signIn === "on") &&
      typeof b.offers === "boolean" &&
      (b.country === null || typeof b.country === "string"),
    without()
  );
  return { signIn, offers, country };
}

/**
 * Ask accounts to text a code (POST /api/v2/phone-codes). Pass `session` when someone is
 * signed in. accounts answers the same way whether or not the number is on an account, and
 * whether or not it sent anything. Keep `encryptionTarget` with `codeId` for provePhoneCode.
 * Refusals are AccountsError `phone_unsupported` (not a US or Canada number), `phone_refused`
 * (it can't get texts), `rate_limited` and `phone_off`.
 */
export async function requestPhoneCode(
  cfg: SdkConfig,
  args: { phone: string; session?: string }
): Promise<{ codeId: string; encryptionTarget: string }> {
  const res = await send(unboundFetch(cfg), "accounts", url(cfg, "/phone-codes"), {
    method: "POST",
    headers: { "content-type": "application/json", ...(args.session !== undefined ? bearer(args.session) : {}) },
    body: JSON.stringify({ phone: args.phone }),
  });
  const { codeId, encryptionTarget } = await accountsJson<{ codeId: string; encryptionTarget: string }>(
    res,
    (b) => typeof b.codeId === "string" && typeof b.encryptionTarget === "string",
    without(args.phone, args.session)
  );
  return { codeId, encryptionTarget };
}

/**
 * Prove the number with the code the person typed, as loginWithEmail does for an email: seal
 * it on the device with `sessionKey` (a fresh P-256 pair by default), trade it at POST
 * /api/v2/phone-codes/verify for a token bound to that key, and sign the login message. The
 * code itself never leaves the device. The answer goes to loginWithPhone, or to attachPhone.
 * Errors before anything is sent are loginWithEmail's.
 */
export async function provePhoneCode(
  cfg: SdkConfig,
  args: { phone: string; codeId: string; code: string; encryptionTarget: string; sessionKey?: SessionKeyPair }
): Promise<PhoneCodeProof> {
  const { phone, codeId, code } = args;
  const proof = await proveCode(cfg, "/phone-codes/verify", { phone }, args, without(phone, code));
  return { phone, codeId, ...proof };
}

/**
 * Sign in to the account that has the number (POST /api/v2/login/phone). The answer is
 * loginWithEmail's with the account's `email`, and its session key is the proof's. No account
 * has the number: NoPhoneAccountError. `deviceKey` is recordSignInWithSession's: with it,
 * accounts sends no new-sign-in email for a device it knows. A proof that doesn't check out,
 * one older than 10 minutes included, is AccountsError `unauthenticated` (401).
 */
export async function loginWithPhone(
  cfg: SdkConfig,
  args: { proof: PhoneCodeProof; deviceKey?: string }
): Promise<EmailLoginResult & { email: string }> {
  const { proof, deviceKey } = args;
  const clean = without(proof.phone, proof.verificationToken);
  const res = await send(unboundFetch(cfg), "accounts", url(cfg, "/login/phone"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      phone: proof.phone,
      codeId: proof.codeId,
      verificationToken: proof.verificationToken,
      sessionPublicKey: proof.sessionKey.publicKey,
      clientSignature: proof.clientSignature,
      ...(deviceKey !== undefined ? { deviceKey } : {}),
    }),
  });
  if (res.status === 404) {
    const err = await AccountsError.fromResponse(res, clean);
    if (err.code === "not_found")
      throw new NoPhoneAccountError(err.message.replace(/^not_found: /, ""), err.retryAfterSeconds);
    throw err;
  }
  const body = await accountsJson<Omit<EmailLoginResult, "sessionKey"> & { email: string }>(
    res,
    (b) => isEmailLoginResult(b) && typeof b.email === "string",
    clean
  );
  return { ...body, sessionKey: proof.sessionKey };
}

/**
 * An UPDATE_USER_PHONE_NUMBER of the stamping user, stamped and not submitted: accounts checks
 * and forwards it. It must hold these fields and no others.
 */
async function stampPhone(
  turnkey: TurnkeyClient,
  organizationId: string,
  update: { userPhoneNumber: string; verificationToken?: string }
): Promise<StampedRequest> {
  const { userId } = await turnkey.getWhoami({ organizationId });
  return turnkey.stampUpdateUserPhoneNumber({
    type: "ACTIVITY_TYPE_UPDATE_USER_PHONE_NUMBER",
    timestampMs: String(Date.now()),
    organizationId,
    parameters: { userId, ...update },
  });
}

/**
 * Put the proven number on the signed-in account (PUT /api/v2/me/phone). `turnkey` must stamp
 * with the user's own credential for the sub-org, normally the session key: Turnkey opens a
 * text-code session only for a number it holds, so the update goes there too.
 *
 * accounts asks before it takes a number away. AccountsError `has_other_phone` (with
 * `details.last2`, the end of the number the account has now): ask the person, then call again
 * with `replace: true`. `on_another_account`: likewise, with `move: true`. `moved_recently`,
 * `cannot_hold_phone` and `phone_code_expired` can't be answered with a flag. If the answer is
 * lost, call again with the same proof. Turnkey errors propagate as they are (an expired session
 * key is `@turnkey/http`'s TurnkeyRequestError), and accounts was then not asked.
 */
export async function attachPhone(
  cfg: SdkConfig,
  turnkey: TurnkeyClient,
  args: { session: string; subOrganizationId: string; proof: PhoneCodeProof; replace?: boolean; move?: boolean }
): Promise<MeResponse> {
  const { session, proof } = args;
  bearer(session); // refuse an empty session before the person is asked to stamp anything
  const { codeId, verificationToken } = proof;
  const signedPhoneUpdate = await stampPhone(turnkey, args.subOrganizationId, {
    userPhoneNumber: proof.phone,
    verificationToken,
  });
  const res = await call(cfg, session, "PUT", "/me/phone", {
    codeId,
    verificationToken,
    signedPhoneUpdate,
    ...(args.replace ? { replace: true } : {}),
    ...(args.move ? { move: true } : {}),
  });
  return readMe(res, without(proof.phone, verificationToken, session));
}

/**
 * Take the number off the signed-in account (DELETE /api/v2/me/phone), and off its Turnkey
 * user. `turnkey` is as for attachPhone. Unlike removePhone, which only clears Turnkey's copy,
 * this ends sign-in by text and permission to text. Turnkey errors propagate as they are, as
 * from attachPhone.
 */
export async function detachPhone(
  cfg: SdkConfig,
  turnkey: TurnkeyClient,
  args: { session: string; subOrganizationId: string }
): Promise<MeResponse> {
  const { session } = args;
  bearer(session); // as in attachPhone
  const signedPhoneRemoval = await stampPhone(turnkey, args.subOrganizationId, { userPhoneNumber: "" });
  return readMe(await call(cfg, session, "DELETE", "/me/phone", { signedPhoneRemoval }), without(session));
}

/**
 * A typed or pasted US or Canada number in E.164: the digits, and a leading + if there is one.
 * Without a +, 10 digits, or 11 starting with 1, become +1…. Anything else is returned as its
 * digits: accounts decides whether a number is valid, so an unfinished or foreign one is
 * `phone_unsupported` there.
 */
export function toUsPhone(typed: string): string {
  const digits = typed.replace(/\D/g, "");
  // Leading: before the first digit. Numbers copied from Contacts start with invisible marks.
  if (/^[^\d+]*\+/.test(typed)) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits;
}
