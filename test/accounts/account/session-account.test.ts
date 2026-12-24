import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { getClientSignatureMessageForSignup } from "@turnkey/core";
import { describe, expect, it, vi } from "vitest";

import { buildLoginSignatureMessage, type EmailCodeProof, signRawP256 } from "../../../src/accounts/account/otp.js";
import {
  addPasskeys,
  buildSignupSignatureMessage,
  deleteAccountWithSession,
  deployWallet,
  getMeWithSession,
  loginWithPasskeySession,
  type PasskeyStamper,
  recordSignInWithSession,
  signUpWithEmail,
} from "../../../src/accounts/account/session-account.js";
import type { SdkConfig } from "../../../src/accounts/config.js";
import { AccountsError, NetworkError, TurnkeyError, UsageError } from "../../../src/accounts/errors.js";
import { tokenClaims, verificationToken } from "../fake-otp.js";

const cfg = (f: unknown, over: Partial<SdkConfig> = {}): SdkConfig => ({
  accountsUrl: "https://accounts.test/",
  dauthUrl: "https://dauth.test",
  directoryUrl: "https://dir.test",
  turnkeyParentOrgId: "parent-org",
  rpcUrls: {},
  fetchImpl: f as typeof fetch,
  ...over,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const wallet = "0x1111111111111111111111111111111111111111";
const SESSION = "tk.session.jwt";

const account = (over: Record<string, unknown> = {}) => ({
  did: null,
  email: "a@b.c",
  emailVerified: true,
  subOrganizationId: "sub",
  walletAddress: wallet,
  smartAccount: null,
  ...over,
});
const me = (over: Record<string, unknown> = {}) => ({
  ...account(),
  hasPasskey: false,
  credentialIds: [],
  hasPhone: false,
  phone: null,
  ...over,
});

const privateKey = "5a".repeat(32);
const publicKey = bytesToHex(p256.getPublicKey(hexToBytes(privateKey), true));
const sessionKey = { privateKey, publicKey };
function proofFor(token = verificationToken(tokenClaims(publicKey))): EmailCodeProof {
  const message = buildLoginSignatureMessage(token, publicKey);
  return {
    verificationToken: token,
    sessionKey,
    clientSignature: {
      publicKey,
      scheme: "CLIENT_SIGNATURE_SCHEME_API_P256",
      message,
      signature: signRawP256(message, privateKey),
    },
  };
}
const passkey = {
  challenge: "Y2hhbGxlbmdl",
  attestation: {
    credentialId: "Y3JlZA",
    clientDataJson: "eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0",
    attestationObject: "o2NmbXRkbm9uZQ",
    transports: ["AUTHENTICATOR_TRANSPORT_INTERNAL", "AUTHENTICATOR_TRANSPORT_HYBRID"],
  },
};

type Call = [string, RequestInit];
const callOf = (f: ReturnType<typeof vi.fn>, i = 0) => f.mock.calls[i] as unknown as Call;
const bodyOf = (f: ReturnType<typeof vi.fn>, i = 0) => JSON.parse(callOf(f, i)[1].body as string);
const header = (f: ReturnType<typeof vi.fn>, name: string, i = 0) => new Headers(callOf(f, i)[1].headers).get(name);

describe("signUpWithEmail", () => {
  const created = { account: account(), session: SESSION };

  it("sends a signupSignature over Turnkey's sign-up message, distinct from clientSignature", async () => {
    const f = vi.fn(async () => json(created, 201));
    const proof = proofFor();
    const r = await signUpWithEmail(cfg(f), { email: "a@b.c", codeId: "c1", proof, passkey });
    expect(r).toEqual(created);
    const [url, init] = callOf(f);
    expect(url).toBe("https://accounts.test/api/v2/accounts");
    expect(init.method).toBe("POST");
    const body = bodyOf(f);
    expect(Object.keys(body).sort()).toEqual([
      "clientSignature",
      "email",
      "passkey",
      "proof",
      "sessionPublicKey",
      "signupSignature",
    ]);
    expect(body.proof).toEqual({ codeId: "c1", verificationToken: proof.verificationToken });
    expect(body.sessionPublicKey).toBe(publicKey);
    expect(body.clientSignature).toEqual(proof.clientSignature);
    expect(body.passkey).toEqual(passkey);
    const s = body.signupSignature;
    expect(Object.keys(s).sort()).toEqual(["message", "publicKey", "scheme", "signature"]);
    expect(s.scheme).toBe("CLIENT_SIGNATURE_SCHEME_API_P256");
    expect(s.publicKey).toBe(publicKey);
    expect(s.message).not.toBe(body.clientSignature.message);
    expect(s.signature).not.toBe(body.clientSignature.signature);
    expect(s.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(p256.verify(hexToBytes(s.signature), utf8ToBytes(s.message), hexToBytes(publicKey), { lowS: false })).toBe(
      true
    );
    // login signature does not verify the sign-up message, and the reverse
    expect(
      p256.verify(hexToBytes(body.clientSignature.signature), utf8ToBytes(s.message), hexToBytes(publicKey), {
        lowS: false,
      })
    ).toBe(false);
  });

  it("the message is @turnkey/core's getClientSignatureMessageForSignup, byte for byte (with and without a passkey)", async () => {
    const token = verificationToken(tokenClaims(publicKey));
    const auth = {
      authenticatorName: "DIMO PASSKEY",
      challenge: passkey.challenge,
      attestation: passkey.attestation,
    };
    for (const withPasskey of [false, true]) {
      const mine = buildSignupSignatureMessage(token, " A@B.c ", withPasskey ? passkey : undefined);
      const core = getClientSignatureMessageForSignup({
        verificationToken: token,
        email: "a@b.c",
        apiKeys: [],
        authenticators: withPasskey ? [auth as never] : [],
        oauthProviders: [],
      }).message;
      expect(mine).toBe(core);
    }
    expect(buildSignupSignatureMessage(token, "a@b.c")).toBe(
      `{"signupV2":{"apiKeys":[],"authenticators":[],"oauthProviders":[],"email":"a@b.c"},"tokenId":"3f1c2b9e-7d4a-4e8b-9c1d-5a6b7c8d9e0f","type":"USAGE_TYPE_SIGNUP"}`
    );
  });

  it("builds the message when the token payload has - or _ (where core's atob throws)", () => {
    let token = "";
    for (let i = 0; i < 200 && !/[-_]/.test(token.split(".")[1] ?? ""); i++) {
      token = verificationToken(tokenClaims(publicKey, { pad: "ÿþ".repeat(i + 1) }));
    }
    expect(token.split(".")[1]).toMatch(/[-_]/);
    expect(JSON.parse(buildSignupSignatureMessage(token, "a@b.c"))).toMatchObject({
      tokenId: "3f1c2b9e-7d4a-4e8b-9c1d-5a6b7c8d9e0f",
      type: "USAGE_TYPE_SIGNUP",
    });
  });

  it("omits passkey and smartAccount when not given, and sends smartAccount's chain when given", async () => {
    const f = vi.fn(async () => json(created, 201));
    await signUpWithEmail(cfg(f), { email: "a@b.c", codeId: "c1", proof: proofFor() });
    expect(bodyOf(f)).not.toHaveProperty("passkey");
    expect(bodyOf(f)).not.toHaveProperty("smartAccount");
    await signUpWithEmail(cfg(f), {
      email: "a@b.c",
      codeId: "c1",
      proof: proofFor(),
      smartAccount: { chain: "BASE" },
    });
    expect(bodyOf(f, 1).smartAccount).toEqual({ chain: "BASE" });
  });

  it("a null smartAccount (a failed deploy) is a normal answer; a session is optional", async () => {
    const f = vi.fn(async () => json({ account: account({ smartAccount: null }) }, 201));
    const r = await signUpWithEmail(cfg(f), { email: "a@b.c", codeId: "c1", proof: proofFor() });
    expect(r.account.smartAccount).toBeNull();
    expect(r.session).toBeUndefined();
  });

  it("409 conflict is an AccountsError; a malformed answer is invalid_response; a bad token is UsageError", async () => {
    const f409 = vi.fn(async () => json({ error: { code: "conflict", message: "account exists: sign in" } }, 409));
    await expect(signUpWithEmail(cfg(f409), { email: "a@b.c", codeId: "c1", proof: proofFor() })).rejects.toMatchObject(
      { code: "conflict", status: 409 }
    );
    const bad = vi.fn(async () => json({ account: { email: "x" } }, 201));
    await expect(signUpWithEmail(cfg(bad), { email: "a@b.c", codeId: "c1", proof: proofFor() })).rejects.toMatchObject({
      code: "invalid_response",
    });
    const none = vi.fn();
    const e = await signUpWithEmail(cfg(none), {
      email: "a@b.c",
      codeId: "c1",
      proof: { ...proofFor(), verificationToken: "not-a-jwt" },
    }).catch((x) => x);
    expect(e).toBeInstanceOf(UsageError);
    expect(none).not.toHaveBeenCalled();
  });
});

describe("the /me calls send Authorization: Bearer <session>", () => {
  const stamped = {
    url: "https://api.turnkey.com/public/v1/submit/create_authenticators",
    body: "{}",
    stamp: { stampHeaderName: "X-Stamp", stampHeaderValue: "v" },
  };
  const calls: [string, (c: SdkConfig) => Promise<unknown>, () => Response][] = [
    ["getMeWithSession", (c) => getMeWithSession(c, SESSION), () => json(me())],
    ["addPasskeys", (c) => addPasskeys(c, SESSION, { signedCreateAuthenticatorsRequest: stamped }), () => json(me())],
    ["deployWallet", (c) => deployWallet(c, SESSION), () => json(me())],
    [
      "deleteAccountWithSession",
      (c) => deleteAccountWithSession(c, SESSION, stamped),
      () => new Response(null, { status: 204 }),
    ],
    [
      "recordSignInWithSession",
      (c) => recordSignInWithSession(c, SESSION, { deviceKey: "a".repeat(22) }),
      () => new Response(null, { status: 204 }),
    ],
  ];
  it.each(calls)("%s", async (_name, call, answer) => {
    const f = vi.fn(async () => answer());
    await call(cfg(f));
    expect(header(f, "authorization")).toBe(`Bearer ${SESSION}`);
  });

  it.each(calls)("%s turns a 401 into AccountsError unauthenticated", async (_name, call) => {
    const f = vi.fn(async () => json({ error: { code: "unauthenticated", message: "no session" } }, 401));
    await expect(call(cfg(f))).rejects.toMatchObject({ code: "unauthenticated", status: 401 });
  });

  it("a rejected fetch is a NetworkError", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("offline");
    });
    await expect(getMeWithSession(cfg(f), SESSION)).rejects.toBeInstanceOf(NetworkError);
  });

  it("an empty session is refused before any request", async () => {
    const f = vi.fn();
    await expect(getMeWithSession(cfg(f), "")).rejects.toBeInstanceOf(UsageError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("getMeWithSession", () => {
  it("GETs /api/v2/me and returns the MeResponse", async () => {
    const answer = me({
      hasPasskey: true,
      credentialIds: ["c1"],
      hasPhone: true,
      phone: { number: "+12125550123", verifiedAt: "2026-12-24T10:00:00.000Z" },
      smartAccount: { address: wallet, chain: "BASE" },
    });
    const f = vi.fn(async () => json(answer));
    expect(await getMeWithSession(cfg(f), SESSION)).toEqual(answer);
    const [url, init] = callOf(f);
    expect(url).toBe("https://accounts.test/api/v2/me");
    expect(init.method ?? "GET").toBe("GET");
  });
  it("reads a /me without phone as phone: null", async () => {
    const { phone: _, ...older } = me();
    const f = vi.fn(async () => json(older));
    expect(older).not.toHaveProperty("phone");
    expect(await getMeWithSession(cfg(f), SESSION)).toEqual(me({ phone: null }));
    // The /me writes answer the same shape.
    expect(await deployWallet(cfg(f), SESSION)).toHaveProperty("phone", null);
  });
  it("a phone that is not { number, verifiedAt } is invalid_response", async () => {
    for (const phone of ["+12125550123", {}, { number: "+12125550123" }]) {
      const f = vi.fn(async () => json(me({ phone })));
      await expect(getMeWithSession(cfg(f), SESSION)).rejects.toMatchObject({ code: "invalid_response" });
    }
  });
  it("a body without hasPasskey, credentialIds and hasPhone is invalid_response", async () => {
    const f = vi.fn(async () => json(account()));
    await expect(getMeWithSession(cfg(f), SESSION)).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("addPasskeys", () => {
  const stamped = (n: string) => ({
    url: `https://api.turnkey.com/public/v1/submit/${n}`,
    body: `{"n":"${n}"}`,
    stamp: { stampHeaderName: "X-Stamp", stampHeaderValue: "v" },
  });
  it("POSTs the create request alone, with no signedAuthenticatorRemoval key (never null)", async () => {
    const f = vi.fn(async () => json(me({ hasPasskey: true })));
    await addPasskeys(cfg(f), SESSION, { signedCreateAuthenticatorsRequest: stamped("create_authenticators") });
    const [url, init] = callOf(f);
    expect(url).toBe("https://accounts.test/api/v2/me/passkeys");
    expect(init.method).toBe("POST");
    expect(bodyOf(f)).toEqual({ signedCreateAuthenticatorsRequest: stamped("create_authenticators") });
    await addPasskeys(cfg(f), SESSION, {
      signedCreateAuthenticatorsRequest: stamped("create_authenticators"),
      signedAuthenticatorRemoval: undefined,
    });
    expect(bodyOf(f, 1)).not.toHaveProperty("signedAuthenticatorRemoval");
    await addPasskeys(cfg(f), SESSION, {
      signedCreateAuthenticatorsRequest: stamped("create_authenticators"),
      signedAuthenticatorRemoval: null as never,
    });
    expect(bodyOf(f, 2)).not.toHaveProperty("signedAuthenticatorRemoval");
  });
  it("sends the removal when given (recovery)", async () => {
    const f = vi.fn(async () => json(me()));
    await addPasskeys(cfg(f), SESSION, {
      signedCreateAuthenticatorsRequest: stamped("create_authenticators"),
      signedAuthenticatorRemoval: stamped("delete_authenticators"),
    });
    expect(bodyOf(f)).toEqual({
      signedCreateAuthenticatorsRequest: stamped("create_authenticators"),
      signedAuthenticatorRemoval: stamped("delete_authenticators"),
    });
  });
});

describe("deployWallet", () => {
  it("POSTs /api/v2/me/deploy with the chain when given, {} when not", async () => {
    const f = vi.fn(async () => json(me({ smartAccount: { address: wallet, chain: "BASE" } })));
    const r = await deployWallet(cfg(f), SESSION, "BASE");
    expect(r.smartAccount).toEqual({ address: wallet, chain: "BASE" });
    expect(callOf(f)[0]).toBe("https://accounts.test/api/v2/me/deploy");
    expect(callOf(f)[1].method).toBe("POST");
    expect(bodyOf(f)).toEqual({ chain: "BASE" });
    await deployWallet(cfg(f), SESSION);
    expect(bodyOf(f, 1)).toEqual({});
  });
  it("409 deployment in progress carries Retry-After", async () => {
    const f = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: "conflict", message: "smart account deployment in progress" } }), {
          status: 409,
          headers: { "retry-after": "5" },
        })
    );
    const e = await deployWallet(cfg(f), SESSION).catch((x) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ code: "conflict", retryAfterSeconds: 5 });
  });
});

describe("deleteAccountWithSession", () => {
  it("DELETEs /api/v2/me with signedDeleteSubOrganizationRequest and resolves on 204", async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    const req = {
      url: "https://api.turnkey.com/public/v1/submit/delete_sub_organization",
      body: "{}",
      stamp: { stampHeaderName: "X-Stamp-Webauthn", stampHeaderValue: "v" },
    };
    await expect(deleteAccountWithSession(cfg(f), SESSION, req)).resolves.toBeUndefined();
    const [url, init] = callOf(f);
    expect(url).toBe("https://accounts.test/api/v2/me");
    expect(init.method).toBe("DELETE");
    expect(bodyOf(f)).toEqual({ signedDeleteSubOrganizationRequest: req });
  });
});

describe("recordSignInWithSession", () => {
  it("POSTs { deviceKey } (and language when given) to /api/v2/me/sign-ins; resolves on 204", async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    await expect(recordSignInWithSession(cfg(f), SESSION, { deviceKey: "k".repeat(22) })).resolves.toBeUndefined();
    expect(callOf(f)[0]).toBe("https://accounts.test/api/v2/me/sign-ins");
    expect(callOf(f)[1].method).toBe("POST");
    expect(bodyOf(f)).toEqual({ deviceKey: "k".repeat(22) });
    await recordSignInWithSession(cfg(f), SESSION, { deviceKey: "k".repeat(22), language: "es" });
    expect(bodyOf(f, 1)).toEqual({ deviceKey: "k".repeat(22), language: "es" });
  });
});

describe("loginWithPasskeySession", () => {
  const stamper: PasskeyStamper = {
    stamp: vi.fn(async () => ({ stampHeaderName: "X-Stamp-Webauthn", stampHeaderValue: "sv" })),
  };

  it("stamps STAMP_LOGIN with the passkey against the parent org and returns { session }", async () => {
    const f = vi.fn(async () =>
      json({
        activity: {
          id: "a",
          status: "ACTIVITY_STATUS_COMPLETED",
          result: { stampLoginResult: { session: "jwt.s.v" } },
        },
      })
    );
    const r = await loginWithPasskeySession(cfg(f), stamper, "02" + "ab".repeat(32));
    expect(r).toEqual({ session: "jwt.s.v" });
    const [url, init] = callOf(f);
    expect(url).toBe("https://api.turnkey.com/public/v1/submit/stamp_login");
    expect(init.method).toBe("POST");
    const body = bodyOf(f);
    expect(body).toMatchObject({
      type: "ACTIVITY_TYPE_STAMP_LOGIN",
      organizationId: "parent-org",
      parameters: { publicKey: "02" + "ab".repeat(32) },
    });
    expect(new Headers(init.headers).get("x-stamp-webauthn")).toBe("sv");
  });

  it("uses cfg.turnkeyApiBaseUrl when set", async () => {
    const f = vi.fn(async () =>
      json({ activity: { status: "ACTIVITY_STATUS_COMPLETED", result: { stampLoginResult: { session: "s" } } } })
    );
    await loginWithPasskeySession(cfg(f, { turnkeyApiBaseUrl: "https://tk.test/" }), stamper, "02" + "ab".repeat(32));
    expect(callOf(f)[0]).toBe("https://tk.test/public/v1/submit/stamp_login");
  });

  it("sends expirationSeconds 1800, as email sessions last", async () => {
    const f = vi.fn(async () =>
      json({ activity: { status: "ACTIVITY_STATUS_COMPLETED", result: { stampLoginResult: { session: "s" } } } })
    );
    await loginWithPasskeySession(cfg(f), stamper, "02" + "ab".repeat(32));
    expect(bodyOf(f).parameters.expirationSeconds).toBe("1800");
  });

  it.each([401, 503])(
    "a non-OK Turnkey answer (%i) is TurnkeyError stamp_login_failed carrying the status",
    async (status) => {
      const f = vi.fn(async () => json({ code: 7, message: "no" }, status));
      const e = await loginWithPasskeySession(cfg(f), stamper, "02" + "ab".repeat(32)).catch((x) => x);
      expect(e).toBeInstanceOf(TurnkeyError);
      expect(e).toMatchObject({ code: "stamp_login_failed", status });
    }
  );

  it("an answer without a session is TurnkeyError stamp_login_failed", async () => {
    const f = vi.fn(async () => json({ activity: { status: "ACTIVITY_STATUS_COMPLETED", result: {} } }));
    await expect(loginWithPasskeySession(cfg(f), stamper, "02" + "ab".repeat(32))).rejects.toMatchObject({
      code: "stamp_login_failed",
    });
  });
});
