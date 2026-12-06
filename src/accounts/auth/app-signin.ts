import { base64urlnopad } from "@scure/base";

import { normalizeUrl, unboundFetch } from "../config.js";
import { DID_RE } from "../core/encoding.js";
import { InvalidSignInCodeError, SigninError, SignInTokenError, UsageError } from "../errors.js";
import type { Signer } from "../signers/types.js";
import { createDpopProof, type DpopKey, jwkThumbprint, publicJwk } from "./dpop.js";
import { clockOffsetFrom, postDauth, serverNow, signChallenge } from "./signin.js";

/** An RFC 7638 SHA-256 thumbprint: 43 base64url characters, no padding (dauth's jktPattern). */
const JKT_RE = /^[A-Za-z0-9_-]{43}$/;
/** Far above any real code (about 300 characters), so a hostile one is refused unread. */
const MAX_CODE_LENGTH = 2048;
const CODE_FIELDS = ["key", "nonce", "signature"];

/** What `/signin/token` takes, and what a sign-in code carries. */
export type SignInCodeBody = { nonce: string; signature: string; key: string };

/** base64url (no padding) of the UTF-8 JSON {"nonce","signature","key"}, in that order. */
export function encodeSignInCode(body: SignInCodeBody): string {
  const json = JSON.stringify({ nonce: body.nonce, signature: body.signature, key: body.key });
  return base64urlnopad.encode(new TextEncoder().encode(json));
}

/** The inverse of encodeSignInCode; anything else is InvalidSignInCodeError. */
export function decodeSignInCode(code: string): SignInCodeBody {
  const bad = (why: string): never => {
    throw new InvalidSignInCodeError(`invalid sign-in code: ${why}`);
  };
  if (typeof code !== "string" || code.length === 0) bad("empty");
  if (code.length > MAX_CODE_LENGTH) bad(`longer than ${MAX_CODE_LENGTH} characters`);
  if (!/^[A-Za-z0-9_-]+$/.test(code)) bad("not base64url without padding");
  let text = "";
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(base64urlnopad.decode(code));
  } catch {
    bad("not base64url of UTF-8");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    bad("not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) bad("not a JSON object");
  const obj = body as Record<string, unknown>;
  if (Object.keys(obj).sort().join(",") !== CODE_FIELDS.join(",")) bad("fields are not exactly nonce, signature, key");
  for (const k of CODE_FIELDS) {
    if (typeof obj[k] !== "string" || obj[k] === "") bad(`${k} is not a non-empty string`);
  }
  return { nonce: obj.nonce as string, signature: obj.signature as string, key: obj.key as string };
}

export interface AppSignInCodeOptions {
  /** dauth's base URL. */
  dauthUrl: string;
  /** The DID signing in (the person). */
  did: string;
  /** The key that signs the challenge: a verification method of `did`. */
  signer: Signer;
  /** That key's verification-method fragment, without '#' (the login uses "wallet"). */
  fragment: string;
  /** The app's DID: the token's only audience. */
  app: string;
  /** RFC 7638 thumbprint of the app's DPoP key (from the sign-in request); the token is bound to it. */
  jkt: string;
  /** Defaults to the global fetch; always called unbound. */
  fetchImpl?: typeof fetch;
}

/**
 * Make a sign-in code for an app (Login With DIMO). Asks dauth for a challenge with
 * audience `[app]`, scope `read` and the app's `jkt`, checks the challenge is for exactly
 * that, signs it with `signer`, and returns the code: base64url (no padding) of the UTF-8 JSON
 * `{"nonce","signature","key"}`, the body of `/signin/token`. Nothing else is sent: only the
 * holder of the app's DPoP key can redeem the code (redeemSignInCode), once, until the
 * challenge expires (5 minutes).
 *
 * Throws UsageError `jkt_invalid` (not 43 base64url characters) or `did_invalid` (`app` is
 * not a did:dimo DID) before any request; SigninError when dauth refuses (an app DID with no
 * profile, for one) or the challenge is for anything else (`invalid_challenge`, before
 * signing); ClockSkewError, NetworkError.
 */
export async function appSignInCode(args: AppSignInCodeOptions): Promise<string> {
  if (typeof args.jkt !== "string" || !JKT_RE.test(args.jkt)) {
    throw new UsageError(
      "jkt_invalid",
      "jkt must be the 43-character base64url SHA-256 thumbprint of the app's DPoP key"
    );
  }
  if (typeof args.app !== "string" || !DID_RE.test(args.app)) {
    throw new UsageError("did_invalid", `app must be a did:dimo DID: ${JSON.stringify(args.app)}`);
  }
  const { nonce, signature } = await signChallenge(unboundFetch(args), normalizeUrl(args.dauthUrl), {
    did: args.did,
    signer: args.signer,
    scope: ["read"],
    audience: [args.app],
    jkt: args.jkt,
  });
  return encodeSignInCode({ nonce, signature, key: args.fragment });
}

export interface RedeemSignInCodeOptions {
  /** dauth's base URL. */
  dauthUrl: string;
  /** The `signInCode` the login returned. */
  code: string;
  /** The DPoP key whose thumbprint was the sign-in request's `jkt`. */
  dpopKey: DpopKey;
  /** The app's DID. */
  app: string;
  /** Defaults to the global fetch; always called unbound. */
  fetchImpl?: typeof fetch;
}

/** A redeemed sign-in: the person's DID and a DPoP-bound dauth token for the app. */
export interface AppSignIn {
  /** The person's DID (the token's `sub`). */
  did: string;
  token: string;
  expiresAt: Date;
  /** The scopes dauth granted (its token response's `scope`, split on spaces). */
  scope: string[];
}

/** base64url JSON segment of a JWT, or undefined. */
function jwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const claims: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(base64urlnopad.decode(parts[1]!))
    );
    return typeof claims === "object" && claims !== null && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Redeem a sign-in code on the app's backend. POSTs the decoded code to
 * `{dauthUrl}/signin/token` with a DPoP proof from `dpopKey`, then checks the token is a
 * sign-in to this app: `aud` contains `app`, `cnf.jkt` is the key's thumbprint and `sub` is a
 * did:dimo DID. The token comes straight from dauth over TLS, so its signature is not checked
 * here (as with an ID token from an OIDC token endpoint). When dauth refuses the proof
 * (`invalid_dpop_proof`) and its Date header shows this clock 5 s or more off its own, the
 * proof is made once more on dauth's clock.
 *
 * Throws InvalidSignInCodeError (a malformed code) or UsageError (`app` not a did:dimo DID,
 * `dpop_key_invalid`) before any request; SigninError when dauth refuses (a used or expired
 * code `invalid_grant`, another key's proof `invalid_dpop_proof`) or answers with no token;
 * ClockSkewError when dauth's Date is more than 24 h off this clock; SignInTokenError when
 * the token is not for this app and key; NetworkError.
 */
export async function redeemSignInCode(args: RedeemSignInCodeOptions): Promise<AppSignIn> {
  if (typeof args.app !== "string" || !DID_RE.test(args.app)) {
    throw new UsageError("did_invalid", `app must be a did:dimo DID: ${JSON.stringify(args.app)}`);
  }
  const body = decodeSignInCode(args.code);
  const jkt = await jwkThumbprint(await publicJwk(args.dpopKey));
  if (jkt !== (await args.dpopKey.thumbprint())) {
    throw new UsageError("dpop_key_invalid", "DpopKey.thumbprint() does not match its jwk()");
  }
  const tokenUrl = `${normalizeUrl(args.dauthUrl)}/signin/token`;
  const f = unboundFetch(args);
  let clockOffsetMs: number | undefined;
  let answered: { date: number; receivedAt: number } | undefined;
  const post = () =>
    postDauth(
      f,
      tokenUrl,
      body,
      async () => ({
        DPoP: await createDpopProof(args.dpopKey, "POST", tokenUrl, undefined, serverNow(clockOffsetMs)),
      }),
      (res, receivedAt) => {
        const date = Date.parse(res.headers.get("date") ?? "");
        answered = Number.isFinite(date) ? { date, receivedAt } : undefined;
      }
    );
  let tok: Record<string, unknown>;
  try {
    tok = await post();
  } catch (err) {
    // dauth takes a proof's iat at most 60 s ahead of its clock, and keeps the challenge when
    // it refuses one. When this clock is 5 s or more off the refusal's Date header, sign the
    // proof once more on dauth's clock; more than 24 h off is ClockSkewError.
    if (!(err instanceof SigninError && err.code === "invalid_dpop_proof" && answered !== undefined)) throw err;
    clockOffsetMs = clockOffsetFrom(answered.date, answered.receivedAt);
    if (clockOffsetMs === undefined) throw err;
    tok = await post();
  }
  if (
    typeof tok.token !== "string" ||
    typeof tok.expires_in !== "number" ||
    (tok.scope !== undefined && typeof tok.scope !== "string")
  ) {
    throw new SigninError("server_error", "malformed token response", 200);
  }
  const claims = jwtClaims(tok.token);
  if (claims === undefined)
    throw new SignInTokenError("token_malformed", "the token is not a JWT with a JSON claim set");
  const aud = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  if (!aud.includes(args.app)) {
    throw new SignInTokenError("audience_mismatch", `the token's aud does not contain ${args.app}`);
  }
  const cnf = claims.cnf as { jkt?: unknown } | null | undefined;
  if (typeof cnf !== "object" || cnf === null || cnf.jkt !== jkt) {
    throw new SignInTokenError("key_mismatch", "the token is not bound to this DPoP key (cnf.jkt)");
  }
  if (typeof claims.sub !== "string" || !DID_RE.test(claims.sub)) {
    throw new SignInTokenError("subject_invalid", "the token's sub is not a did:dimo DID");
  }
  const scope = typeof tok.scope === "string" ? tok.scope : typeof claims.scope === "string" ? claims.scope : "";
  return {
    did: claims.sub,
    token: tok.token,
    expiresAt: new Date(Date.now() + tok.expires_in * 1000),
    scope: scope.split(" ").filter(Boolean),
  };
}
