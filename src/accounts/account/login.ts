import type { TurnkeyClient } from "@turnkey/http";

import { normalizeUrl, type SdkConfig, send, unboundFetch } from "../config.js";
import { AccountsError, NoAccountError, TurnkeyError } from "../errors.js";
import { listWalletAccounts } from "../signers/wallet-accounts.js";
import { lookupByWallet } from "./accounts.js";
import { type EmailCodeArgs, proveEmailCode, type SessionKeyPair } from "./otp.js";
import { accountsJson } from "./response.js";

export type LoginResult = {
  subOrganizationId: string;
  walletAddress: `0x${string}`;
  did: string | null;
};

/**
 * loginWithEmail's answer (POST /api/v2/login/email, cross-repo contract 2): LoginResult, the
 * Turnkey session, and two facts about the account, for the app to check before the user
 * relies on it.
 * - `session`: OTP_LOGIN_V2's session JWT. `sessionKey` is now an expiring API key of the
 *   account's Turnkey user: stamp Turnkey requests with it (`@turnkey/api-key-stamper`'s
 *   ApiKeyStamper with `apiPublicKey: sessionKey.publicKey`, `apiPrivateKey:
 *   sessionKey.privateKey`). The JWT carries the expiry and the ids. Keep the private key on
 *   the device.
 * - `sessionKey`: the key pair the code was sealed with and the session is (the one given, or
 *   a fresh one).
 * - `emailVerified`: the account's email was proven. false means the account was created
 *   without proof of the inbox, so whoever logs in now may not be whoever made it.
 * - `otherCredentials`: the account's sub-org holds a passkey or API key that this login
 *   did not create.
 * Open signup lets anyone create an account for an email address with their own passkey and
 * signing key. `emailVerified: false` together with `otherCredentials: true` is that case:
 * someone else may already control the wallet and the DID, so warn the user (or stop) before
 * they link vehicles or receive funds.
 */
export type EmailLoginResult = LoginResult & {
  session: string;
  sessionKey: SessionKeyPair;
  emailVerified: boolean;
  otherCredentials: boolean;
};

/** Where accounts sends the code: the account's email (default) or the phone Turnkey holds for it. */
export type EmailCodeChannel = "email" | "sms";

const isAddress = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

const isLoginResult = (b: Record<string, unknown>): boolean =>
  typeof b.subOrganizationId === "string" &&
  isAddress(b.walletAddress) &&
  (b.did === null || typeof b.did === "string");

// Both flags are required: a missing one is invalid_response, never a reassuring default.
export const isEmailLoginResult = (b: Record<string, unknown>): boolean =>
  isLoginResult(b) &&
  typeof b.session === "string" &&
  typeof b.emailVerified === "boolean" &&
  typeof b.otherCredentials === "boolean";

/**
 * Ask accounts to send a one-time code (POST /api/v2/email-codes). accounts answers the same
 * way whether or not anything was sent. `encryptionTarget` is Turnkey's signed target that
 * loginWithEmail (or createAccount) seals the code to: keep it with `codeId`.
 */
export async function requestEmailCode(
  cfg: SdkConfig,
  args: { email: string; channel?: EmailCodeChannel }
): Promise<{ codeId: string; encryptionTarget: string }> {
  const res = await send(unboundFetch(cfg), "accounts", `${normalizeUrl(cfg.accountsUrl)}/api/v2/email-codes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: args.email, ...(args.channel !== undefined ? { channel: args.channel } : {}) }),
  });
  const { codeId, encryptionTarget } = await accountsJson<{ codeId: string; encryptionTarget: string }>(
    res,
    (b) => typeof b.codeId === "string" && typeof b.encryptionTarget === "string"
  );
  return { codeId, encryptionTarget };
}

/**
 * Log in (or recover) with the code from requestEmailCode, on Turnkey's current OTP flow.
 * On the device, the SDK seals the code and the session public key to Turnkey's enclave
 * (`encryptionTarget`), trades the sealed bundle at POST /api/v2/email-codes/verify for a
 * verification token bound to the session key, signs the login message with that key, and
 * sends token and signature to POST /api/v2/login/email. The code itself never leaves the
 * device. `sessionKey` defaults to a fresh P-256 pair.
 *
 * `deviceKey` is recordSignInWithSession's. It matters for a texted code (requestEmailCode's
 * `sms` channel), where accounts itself emails the account about the sign-in: with it, accounts
 * sends no email for a device it knows. After an emailed code accounts ignores it.
 *
 * A proven code for an email with no account is NoAccountError (404 `not_found`, a subclass of
 * AccountsError) that carries the proof it sent: `catch (e) { if (e instanceof NoAccountError)
 * await signUpWithEmail(cfg, { email, codeId, proof: e.proof }) }`. Other errors are as before.
 *
 * Returns accounts' answer with `session` and the `sessionKey` (see EmailLoginResult). An
 * answer without `session` and both booleans is AccountsError `invalid_response`. Errors
 * before anything is sent: UsageError `key_pair_invalid` (a bad `sessionKey`), TurnkeyError
 * `encryption_target_invalid` (a target Turnkey's enclave didn't sign).
 */
export async function loginWithEmail(
  cfg: SdkConfig,
  args: EmailCodeArgs & { deviceKey?: string }
): Promise<EmailLoginResult> {
  const proof = await proveEmailCode(cfg, args);
  const { verificationToken, sessionKey, clientSignature } = proof;
  const res = await send(unboundFetch(cfg), "accounts", `${normalizeUrl(cfg.accountsUrl)}/api/v2/login/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: args.email,
      codeId: args.codeId,
      verificationToken,
      sessionPublicKey: sessionKey.publicKey,
      clientSignature,
      ...(args.deviceKey !== undefined ? { deviceKey: args.deviceKey } : {}),
    }),
  });
  if (res.status === 404) {
    const err = await AccountsError.fromResponse(res);
    if (err.code === "not_found")
      throw new NoAccountError(err.message.replace(/^not_found: /, ""), err.retryAfterSeconds, proof);
    throw err;
  }
  const body = await accountsJson<Omit<EmailLoginResult, "sessionKey">>(res, isEmailLoginResult);
  return { ...body, sessionKey };
}

/**
 * The name prefix of every org's Turnkey sub-org: accounts names them "DIMO org <uuid>"
 * (orgs spec §3). A person's sub-org is "DIMO <email>", and an email has no space.
 */
const ORG_SUB_ORG_PREFIX = "DIMO org ";

/**
 * Passkey login. `turnkey` must be stamped by the passkey. whoami (against the parent org)
 * returns the sub-org; its Ethereum account on m/44'/60'/0'/0/0 is the wallet.
 * A passkey of an org's sub-org (whoami's organizationName starts with "DIMO org ") is
 * TurnkeyError `org_sub_org`, before anything else is read: its org-root wallet sits at the
 * same path, and logging in there would look like an account without a DID (and claimDid
 * would make a person DID rooted in the org's key). Ask the user for their own passkey.
 * This guards against picking the wrong passkey; it is not a security boundary (it trusts the
 * naming convention, and a whoami without organizationName logs in as before).
 */
export async function loginWithPasskey(cfg: SdkConfig, args: { turnkey: TurnkeyClient }): Promise<LoginResult> {
  const { turnkey } = args;
  const who = await turnkey.getWhoami({
    organizationId: cfg.turnkeyParentOrgId,
  });
  const subOrganizationId = who.organizationId;
  if (typeof who.organizationName === "string" && who.organizationName.startsWith(ORG_SUB_ORG_PREFIX)) {
    throw new TurnkeyError(
      "org_sub_org",
      `the passkey belongs to an org's sub-organization (${subOrganizationId}), not to a person's account`
    );
  }
  const accounts = await listWalletAccounts(turnkey, subOrganizationId);
  const matches = accounts.filter(
    (a) => a.addressFormat === "ADDRESS_FORMAT_ETHEREUM" && a.path === "m/44'/60'/0'/0/0"
  );
  if (matches.length > 1) {
    throw new TurnkeyError(
      "wallet_ambiguous",
      "multiple Ethereum accounts on m/44'/60'/0'/0/0 in the passkey's sub-organization; cannot pick the wallet"
    );
  }
  const eth = matches[0];
  if (!eth) {
    throw new TurnkeyError(
      "wallet_missing",
      "no Ethereum account on m/44'/60'/0'/0/0 in the passkey's sub-organization"
    );
  }
  const walletAddress = eth.address as `0x${string}`;
  const did = await lookupByWallet(cfg, { address: walletAddress });
  return { subOrganizationId, walletAddress, did };
}
