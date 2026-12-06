import { base64urlnopad } from "@scure/base";
import { afterEach, describe, expect, it, vi } from "vitest";

import { appSignInCode, redeemSignInCode } from "../../../src/accounts/auth/app-signin.js";
import { generateDpopKey, jwkThumbprint } from "../../../src/accounts/auth/dpop.js";
import { verifyOpSignature } from "../../../src/accounts/core/index.js";
import {
  ClockSkewError,
  InvalidSignInCodeError,
  NetworkError,
  SigninError,
  SignInTokenError,
  UsageError,
} from "../../../src/accounts/errors.js";
import { WebCryptoP256Signer } from "../../../src/accounts/signers/webcrypto.js";
import { fakeDauth, type Handler, json, router } from "../helpers.js";

afterEach(() => vi.unstubAllGlobals());

const DAUTH = "https://dauth.test";
const PERSON = "did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa";
const APP = "did:dimo:bbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_APP = "did:dimo:cccccccccccccccccccccccc";

const enc = new TextEncoder();
const b64u = (s: string) => base64urlnopad.encode(enc.encode(s));
const unb64u = (s: string) => new TextDecoder().decode(base64urlnopad.decode(s));
/** A JWT with these claims; dauth signs it, but the SDK reads it without checking the signature. */
const jwt = (claims: Record<string, unknown>) =>
  `${b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64u(JSON.stringify(claims))}.c2ln`;
const proofParts = (proof: string) => proof.split(".").map((p, i) => (i < 2 ? JSON.parse(unb64u(p)) : p));
const fetchOf = (f: ReturnType<typeof router>) => f as unknown as typeof fetch;
const bodyOf = (f: ReturnType<typeof router>, i: number) =>
  JSON.parse((f.mock.calls[i]![1] as RequestInit).body as string);

/** A code as the login makes it. */
const codeOf = (body: unknown) => b64u(JSON.stringify(body));

/**
 * dauth's /signin/token for one challenge: it checks the DPoP proof's key against the
 * challenge's jkt (as dauth does before anything else) and issues a token for it.
 */
function fakeToken(opts: {
  jkt: () => string;
  claims?: (jkt: string) => Record<string, unknown>;
  response?: Record<string, unknown>;
}): Handler {
  return async (url, init) => {
    if (!url.endsWith("/signin/token")) return json({ error: "not_found" }, 404);
    const proof = new Headers(init.headers).get("DPoP");
    if (!proof) return json({ error: "invalid_dpop_proof", error_description: "a DPoP proof is required" }, 400);
    const [header] = proofParts(proof);
    if ((await jwkThumbprint(header.jwk)) !== opts.jkt()) {
      return json({ error: "invalid_dpop_proof", error_description: "not the challenge's key" }, 400);
    }
    const claims = opts.claims?.(opts.jkt()) ?? { sub: PERSON, aud: [APP], cnf: { jkt: opts.jkt() }, scope: "read" };
    return json({ token: jwt(claims), token_type: "DPoP", expires_in: 3600, scope: "read", ...opts.response });
  };
}

describe("appSignInCode", () => {
  it("asks dauth for a challenge with audience [app], scope read and the app's jkt; signs it; encodes the code", async () => {
    const signer = await WebCryptoP256Signer.generate();
    const appKey = await generateDpopKey();
    const jkt = await appKey.thumbprint();
    let challenge = "";
    const dauth = fakeDauth();
    const f = router({
      [DAUTH]: async (url, init) => {
        const res = await dauth(url, init);
        if (url.endsWith("/signin/challenge")) challenge = (await res.clone().json()).challenge;
        return res;
      },
    });
    const code = await appSignInCode({
      dauthUrl: `${DAUTH}/`,
      did: PERSON,
      signer,
      fragment: "wallet",
      app: APP,
      jkt,
      fetchImpl: fetchOf(f),
    });

    expect(f).toHaveBeenCalledTimes(1); // the challenge only: the app redeems the code
    expect(f.mock.calls[0]![0]).toBe(`${DAUTH}/signin/challenge`);
    expect(bodyOf(f, 0)).toEqual({ did: PERSON, scope: "read", jkt, audience: [APP] });

    // base64url, no padding, of the UTF-8 JSON {"nonce","signature","key"}, exactly.
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    const text = unb64u(code);
    const decoded = JSON.parse(text);
    expect(Object.keys(decoded)).toEqual(["nonce", "signature", "key"]);
    expect(text).toBe(JSON.stringify({ nonce: "n1", signature: decoded.signature, key: "wallet" }));
    expect(verifyOpSignature(enc.encode(challenge), decoded.signature, signer.didKey)).toBe(true);
  });

  it("refuses a challenge that is not for exactly [app] before signing", async () => {
    const signer = await WebCryptoP256Signer.generate();
    const sign = vi.spyOn(signer, "sign");
    const dauth = fakeDauth();
    const f = router({
      [DAUTH]: async (url, init) => {
        const res = await dauth(url, init);
        const body = await res.json();
        body.challenge = body.challenge.replace(`For: ${APP}`, `For: ${APP}, ${OTHER_APP}`);
        return json(body);
      },
    });
    const err = await appSignInCode({
      dauthUrl: DAUTH,
      did: PERSON,
      signer,
      fragment: "wallet",
      app: APP,
      jkt: await (await generateDpopKey()).thumbprint(),
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SigninError);
    expect(err).toMatchObject({ code: "invalid_challenge" });
    expect(sign).not.toHaveBeenCalled();
  });

  it("surfaces dauth's refusal (an app DID with no profile) as SigninError", async () => {
    const f = router({
      [DAUTH]: async () =>
        json({ error: "invalid_request", error_description: "requested audience is not allowed" }, 400),
    });
    const err = await appSignInCode({
      dauthUrl: DAUTH,
      did: PERSON,
      signer: await WebCryptoP256Signer.generate(),
      fragment: "wallet",
      app: APP,
      jkt: await (await generateDpopKey()).thumbprint(),
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SigninError);
    expect(err).toMatchObject({ code: "invalid_request", status: 400 });
  });

  it("refuses a jkt that is not 43 base64url characters, and an app that is not a did:dimo, before any request", async () => {
    const f = router({});
    const args = {
      dauthUrl: DAUTH,
      did: PERSON,
      signer: await WebCryptoP256Signer.generate(),
      fragment: "wallet",
      app: APP,
      jkt: await (await generateDpopKey()).thumbprint(),
      fetchImpl: fetchOf(f),
    };
    for (const jkt of ["", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}=`, `${"a".repeat(42)}+`]) {
      const err = await appSignInCode({ ...args, jkt }).catch((e: unknown) => e);
      expect(err, jkt).toBeInstanceOf(UsageError);
      expect(err).toMatchObject({ code: "jkt_invalid" });
    }
    for (const app of ["", "https://fleet.example", "did:dimo:short", "did:web:fleet.example"]) {
      const err = await appSignInCode({ ...args, app }).catch((e: unknown) => e);
      expect(err, app).toBeInstanceOf(UsageError);
      expect(err).toMatchObject({ code: "did_invalid" });
    }
    expect(f).not.toHaveBeenCalled();
  });
});

describe("redeemSignInCode", () => {
  const CODE = { nonce: "n1", signature: "c2lnbmF0dXJl", key: "wallet" };

  it("posts the decoded code to /signin/token with a DPoP proof from dpopKey and returns the sign-in", async () => {
    const dpopKey = await generateDpopKey();
    const jkt = await dpopKey.thumbprint();
    const f = router({ [DAUTH]: fakeToken({ jkt: () => jkt }) });
    const before = Date.now();
    const res = await redeemSignInCode({
      dauthUrl: `${DAUTH}//`,
      code: codeOf(CODE),
      dpopKey,
      app: APP,
      fetchImpl: fetchOf(f),
    });

    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]![0]).toBe(`${DAUTH}/signin/token`);
    expect(bodyOf(f, 0)).toEqual(CODE);
    const [header, claims] = proofParts(new Headers((f.mock.calls[0]![1] as RequestInit).headers).get("DPoP")!);
    expect(header).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
    expect(await jwkThumbprint(header.jwk)).toBe(jkt);
    expect(claims).toMatchObject({ htm: "POST", htu: `${DAUTH}/signin/token` });
    expect(claims.ath).toBeUndefined();

    expect(res.did).toBe(PERSON);
    expect(res.token.split(".")).toHaveLength(3);
    expect(res.scope).toEqual(["read"]);
    expect(res.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(res.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  it("accepts an aud that is a single string, and one that lists the app among others", async () => {
    const dpopKey = await generateDpopKey();
    const jkt = await dpopKey.thumbprint();
    for (const aud of [APP, [OTHER_APP, APP]]) {
      const f = router({
        [DAUTH]: fakeToken({ jkt: () => jkt, claims: (k) => ({ sub: PERSON, aud, cnf: { jkt: k }, scope: "read" }) }),
      });
      const res = await redeemSignInCode({
        dauthUrl: DAUTH,
        code: codeOf(CODE),
        dpopKey,
        app: APP,
        fetchImpl: fetchOf(f),
      });
      expect(res.did).toBe(PERSON);
    }
  });

  const mismatches: [string, (jkt: string) => Record<string, unknown>, string][] = [
    ["a token for another app", (jkt) => ({ sub: PERSON, aud: [OTHER_APP], cnf: { jkt } }), "audience_mismatch"],
    ["a token with no aud", (jkt) => ({ sub: PERSON, cnf: { jkt } }), "audience_mismatch"],
    [
      "an aud that only contains the app",
      (jkt) => ({ sub: PERSON, aud: `${APP}x`, cnf: { jkt } }),
      "audience_mismatch",
    ],
    ["a token bound to another key", () => ({ sub: PERSON, aud: [APP], cnf: { jkt: "x".repeat(43) } }), "key_mismatch"],
    ["a token bound to no key", () => ({ sub: PERSON, aud: [APP] }), "key_mismatch"],
    ["a sub that is not a DID", (jkt) => ({ sub: "0xabc", aud: [APP], cnf: { jkt } }), "subject_invalid"],
    ["a sub that is another DID method", (jkt) => ({ sub: "did:web:x", aud: [APP], cnf: { jkt } }), "subject_invalid"],
    ["no sub", (jkt) => ({ aud: [APP], cnf: { jkt } }), "subject_invalid"],
  ];
  for (const [label, claims, code] of mismatches) {
    it(`refuses ${label} (SignInTokenError ${code})`, async () => {
      const dpopKey = await generateDpopKey();
      const jkt = await dpopKey.thumbprint();
      const f = router({ [DAUTH]: fakeToken({ jkt: () => jkt, claims }) });
      const err = await redeemSignInCode({
        dauthUrl: DAUTH,
        code: codeOf(CODE),
        dpopKey,
        app: APP,
        fetchImpl: fetchOf(f),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SignInTokenError);
      expect(err).toMatchObject({ code, name: "SignInTokenError" });
    });
  }

  it("refuses a token response that is not a JWT, or has no token or expires_in (token_malformed / server_error)", async () => {
    const dpopKey = await generateDpopKey();
    const jkt = await dpopKey.thumbprint();
    const run = (response: Record<string, unknown>) =>
      redeemSignInCode({
        dauthUrl: DAUTH,
        code: codeOf(CODE),
        dpopKey,
        app: APP,
        fetchImpl: fetchOf(router({ [DAUTH]: fakeToken({ jkt: () => jkt, response }) })),
      }).catch((e: unknown) => e);
    for (const token of ["opaque", "a.b.c", `x.${b64u("[1]")}.y`]) {
      expect(await run({ token })).toMatchObject({ name: "SignInTokenError", code: "token_malformed" });
    }
    expect(await run({ token: 7 })).toMatchObject({ name: "SigninError", code: "server_error" });
    expect(await run({ expires_in: "3600" })).toMatchObject({ name: "SigninError", code: "server_error" });
  });

  it("surfaces dauth's refusal (a used code, the wrong DPoP key) as SigninError", async () => {
    const dpopKey = await generateDpopKey();
    const other = await generateDpopKey();
    const otherJkt = await other.thumbprint();
    const wrongKey = await redeemSignInCode({
      dauthUrl: DAUTH,
      code: codeOf(CODE),
      dpopKey,
      app: APP,
      fetchImpl: fetchOf(router({ [DAUTH]: fakeToken({ jkt: () => otherJkt }) })),
    }).catch((e: unknown) => e);
    expect(wrongKey).toBeInstanceOf(SigninError);
    expect(wrongKey).toMatchObject({ code: "invalid_dpop_proof", status: 400 });

    const used = await redeemSignInCode({
      dauthUrl: DAUTH,
      code: codeOf(CODE),
      dpopKey,
      app: APP,
      fetchImpl: fetchOf(
        router({
          [DAUTH]: async () =>
            json({ error: "invalid_grant", error_description: "challenge not found, already used, or expired" }, 401),
        })
      ),
    }).catch((e: unknown) => e);
    expect(used).toBeInstanceOf(SigninError);
    expect(used).toMatchObject({ code: "invalid_grant", status: 401 });
  });

  describe("a backend clock that is off dauth's", () => {
    /**
     * dauth's /signin/token with its own clock `skewMs` from ours: a proof whose iat is more
     * than 60 s ahead or 300 s behind its clock is refused (400 invalid_dpop_proof, the
     * challenge kept), and every answer carries its Date header.
     */
    function skewedDauth(
      jkt: string,
      skewMs: number,
      opts: { date?: boolean; always?: "invalid_dpop_proof" | "invalid_grant" } = {}
    ) {
      const iats: number[] = [];
      const handler: Handler = async (_url, init) => {
        const server = Date.now() + skewMs;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (opts.date !== false) headers.date = new Date(server).toUTCString();
        const answer = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers });
        const [, claims] = proofParts(new Headers(init.headers).get("DPoP")!);
        iats.push(claims.iat);
        const now = Math.floor(server / 1000);
        if (opts.always === "invalid_grant") {
          return answer({ error: "invalid_grant", error_description: "challenge not found" }, 401);
        }
        if (opts.always === "invalid_dpop_proof" || claims.iat > now + 60 || claims.iat < now - 300) {
          return answer({ error: "invalid_dpop_proof", error_description: "iat outside the allowed window" }, 400);
        }
        const token = jwt({ sub: PERSON, aud: [APP], cnf: { jkt }, scope: "read" });
        return answer({ token, token_type: "DPoP", expires_in: 3600, scope: "read" }, 200);
      };
      return { handler, iats, serverSeconds: () => Math.floor((Date.now() + skewMs) / 1000) };
    }

    const redeem = async (handler: Handler, dpopKey: Awaited<ReturnType<typeof generateDpopKey>>) => {
      const f = router({ [DAUTH]: handler });
      const res = await redeemSignInCode({
        dauthUrl: DAUTH,
        code: codeOf(CODE),
        dpopKey,
        app: APP,
        fetchImpl: fetchOf(f),
      }).catch((e: unknown) => e);
      return { res, calls: f.mock.calls.length };
    };

    it("retries once with the proof's iat on dauth's clock (its Date header) when this clock runs fast", async () => {
      const dpopKey = await generateDpopKey();
      const dauth = skewedDauth(await dpopKey.thumbprint(), -120_000); // our clock is 2 minutes fast
      const { res, calls } = await redeem(dauth.handler, dpopKey);
      expect(res).toMatchObject({ did: PERSON, scope: ["read"] });
      expect(calls).toBe(2);
      expect(dauth.iats[0]! - dauth.serverSeconds()).toBeGreaterThanOrEqual(119);
      expect(Math.abs(dauth.iats[1]! - dauth.serverSeconds())).toBeLessThanOrEqual(2);
    });

    it("and when it runs slow", async () => {
      const dpopKey = await generateDpopKey();
      const dauth = skewedDauth(await dpopKey.thumbprint(), 600_000); // 10 minutes slow
      const { res, calls } = await redeem(dauth.handler, dpopKey);
      expect(res).toMatchObject({ did: PERSON });
      expect(calls).toBe(2);
    });

    it("retries only once", async () => {
      const dpopKey = await generateDpopKey();
      const dauth = skewedDauth(await dpopKey.thumbprint(), -120_000, { always: "invalid_dpop_proof" });
      const { res, calls } = await redeem(dauth.handler, dpopKey);
      expect(res).toBeInstanceOf(SigninError);
      expect(res).toMatchObject({ code: "invalid_dpop_proof" });
      expect(calls).toBe(2);
    });

    it("does not retry without a Date header, or when the Date agrees with this clock", async () => {
      const dpopKey = await generateDpopKey();
      const jkt = await dpopKey.thumbprint();
      for (const dauth of [
        skewedDauth(jkt, -120_000, { date: false }),
        skewedDauth(jkt, 0, { always: "invalid_dpop_proof" }),
      ]) {
        const { res, calls } = await redeem(dauth.handler, dpopKey);
        expect(res).toMatchObject({ name: "SigninError", code: "invalid_dpop_proof" });
        expect(calls).toBe(1);
      }
    });

    it("does not retry another refusal, whatever the Date says", async () => {
      const dpopKey = await generateDpopKey();
      const dauth = skewedDauth(await dpopKey.thumbprint(), -120_000, { always: "invalid_grant" });
      const { res, calls } = await redeem(dauth.handler, dpopKey);
      expect(res).toMatchObject({ name: "SigninError", code: "invalid_grant" });
      expect(calls).toBe(1);
    });

    it("refuses to correct a clock more than 24 hours off (ClockSkewError)", async () => {
      const dpopKey = await generateDpopKey();
      const dauth = skewedDauth(await dpopKey.thumbprint(), -2 * 86_400_000);
      const { res, calls } = await redeem(dauth.handler, dpopKey);
      expect(res).toBeInstanceOf(ClockSkewError);
      expect(calls).toBe(1);
    });

    it("ignores a skewed Date on a success", async () => {
      const dpopKey = await generateDpopKey();
      const dauth = skewedDauth(await dpopKey.thumbprint(), -30_000); // within dauth's window
      const { res, calls } = await redeem(dauth.handler, dpopKey);
      expect(res).toMatchObject({ did: PERSON });
      expect(calls).toBe(1);
    });
  });

  it("wraps a fetch rejection in NetworkError", async () => {
    const err = await redeemSignInCode({
      dauthUrl: DAUTH,
      code: codeOf(CODE),
      dpopKey: await generateDpopKey(),
      app: APP,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ service: "dauth" });
  });

  const malformed: Record<string, string> = {
    empty: "",
    "not base64url": "a+b/",
    padded: `${codeOf(CODE)}=`,
    "a space": ` ${codeOf(CODE)}`,
    "not UTF-8": base64urlnopad.encode(new Uint8Array([0x7b, 0xff, 0x7d])),
    "not JSON": b64u("nonce=n1"),
    "a JSON array": b64u(JSON.stringify(["n1", "sig", "wallet"])),
    "JSON null": b64u("null"),
    "an extra field": codeOf({ ...CODE, aud: APP }),
    "no key": codeOf({ nonce: "n1", signature: "sig" }),
    "no nonce": codeOf({ signature: "sig", key: "wallet" }),
    "no signature": codeOf({ nonce: "n1", key: "wallet" }),
    "a number": codeOf({ ...CODE, nonce: 1 }),
    "an empty signature": codeOf({ ...CODE, signature: "" }),
    "too long": codeOf({ ...CODE, signature: "s".repeat(4096) }),
  };
  for (const [label, code] of Object.entries(malformed)) {
    it(`refuses a malformed code before any request: ${label}`, async () => {
      const f = router({});
      const err = await redeemSignInCode({
        dauthUrl: DAUTH,
        code,
        dpopKey: await generateDpopKey(),
        app: APP,
        fetchImpl: fetchOf(f),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidSignInCodeError);
      expect(err).toMatchObject({ code: "sign_in_code_invalid", name: "InvalidSignInCodeError" });
      expect(f).not.toHaveBeenCalled();
    });
  }

  it("refuses an app that is not a did:dimo, and a DpopKey whose thumbprint() disagrees with its jwk()", async () => {
    const f = router({});
    const key = await generateDpopKey();
    const notDid = await redeemSignInCode({
      dauthUrl: DAUTH,
      code: codeOf(CODE),
      dpopKey: key,
      app: "fleet",
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(notDid).toMatchObject({ name: "UsageError", code: "did_invalid" });
    const badKey = await redeemSignInCode({
      dauthUrl: DAUTH,
      code: codeOf(CODE),
      dpopKey: { ...key, thumbprint: async () => "other" },
      app: APP,
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(badKey).toMatchObject({ name: "UsageError", code: "dpop_key_invalid" });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("appSignInCode then redeemSignInCode", () => {
  /** One dauth for both halves: the token is issued for what the challenge recorded. */
  function statefulDauth() {
    const challenges = new Map<string, { did: string; audience: string[]; jkt: string }>();
    let n = 0;
    return async (url: string, init: RequestInit): Promise<Response> => {
      const body = JSON.parse(init.body as string);
      if (url.endsWith("/signin/challenge")) {
        const nonce = `nonce-${++n}`;
        challenges.set(nonce, { did: body.did, audience: body.audience, jkt: body.jkt });
        return json({
          nonce,
          challenge: `dimo.org wants you to sign in as\n${body.did}\n\nFor: ${body.audience.join(", ")}\nScope: ${body.scope}\nKey: ${body.jkt}\n\nNonce: ${nonce}\nIssued At: a\nExpiration Time: b`,
        });
      }
      const ch = challenges.get(body.nonce);
      if (!ch) return json({ error: "invalid_grant", error_description: "challenge not found" }, 401);
      const [header] = proofParts(new Headers(init.headers).get("DPoP")!);
      if ((await jwkThumbprint(header.jwk)) !== ch.jkt) {
        return json({ error: "invalid_dpop_proof", error_description: "not the challenge's key" }, 400);
      }
      challenges.delete(body.nonce);
      const claims = { sub: ch.did, aud: ch.audience, cnf: { jkt: ch.jkt }, scope: "read", vm: body.key };
      return json({ token: jwt(claims), token_type: "DPoP", expires_in: 3600, scope: "read" });
    };
  }

  it("the app redeems the person's code once, and only with its own key", async () => {
    const f = router({ [DAUTH]: statefulDauth() });
    const appKey = await generateDpopKey();
    const code = await appSignInCode({
      dauthUrl: DAUTH,
      did: PERSON,
      signer: await WebCryptoP256Signer.generate(),
      fragment: "wallet",
      app: APP,
      jkt: await appKey.thumbprint(),
      fetchImpl: fetchOf(f),
    });

    const stolen = await redeemSignInCode({
      dauthUrl: DAUTH,
      code,
      dpopKey: await generateDpopKey(),
      app: APP,
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(stolen).toMatchObject({ name: "SigninError", code: "invalid_dpop_proof" });

    const res = await redeemSignInCode({ dauthUrl: DAUTH, code, dpopKey: appKey, app: APP, fetchImpl: fetchOf(f) });
    expect(res).toMatchObject({ did: PERSON, scope: ["read"] });

    const again = await redeemSignInCode({
      dauthUrl: DAUTH,
      code,
      dpopKey: appKey,
      app: APP,
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(again).toMatchObject({ name: "SigninError", code: "invalid_grant" });
  });

  it("another app holding the same key can't use the code: the token is not for it", async () => {
    const f = router({ [DAUTH]: statefulDauth() });
    const appKey = await generateDpopKey();
    const code = await appSignInCode({
      dauthUrl: DAUTH,
      did: PERSON,
      signer: await WebCryptoP256Signer.generate(),
      fragment: "wallet",
      app: APP,
      jkt: await appKey.thumbprint(),
      fetchImpl: fetchOf(f),
    });
    const err = await redeemSignInCode({
      dauthUrl: DAUTH,
      code,
      dpopKey: appKey,
      app: OTHER_APP,
      fetchImpl: fetchOf(f),
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "SignInTokenError", code: "audience_mismatch" });
  });
});
