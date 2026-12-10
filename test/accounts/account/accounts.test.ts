import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { ApiKeyStamper, SignatureFormat } from "@turnkey/api-key-stamper";
import { getClientSignatureMessageForLogin } from "@turnkey/core";
import { describe, expect, it, vi } from "vitest";

import {
  type AccountView,
  createAccount,
  type CreateAccountInput,
  getMe,
  lookupByWallet,
  recordSignIn,
} from "../../../src/accounts/account/accounts.js";
import { generateDpopKey } from "../../../src/accounts/auth/dpop.js";
import type { Session } from "../../../src/accounts/auth/signin.js";
import { SIGNUP_POP_MESSAGE, verifyOpSignature } from "../../../src/accounts/core/index.js";
import { AccountsError, LinkRequiredError, TurnkeyError } from "../../../src/accounts/errors.js";
import { WebCryptoP256Signer } from "../../../src/accounts/signers/webcrypto.js";
import { fakeEnclave, jsonLeaves, tokenClaims, verificationToken } from "../fake-otp.js";
import { cfgFor, json, router } from "./../helpers.js";

// Turnkey's enclave signs encryption targets with a key tests can't use: check them against
// the test enclave's key instead.
vi.mock("@turnkey/crypto", async (importOriginal) =>
  (await import("../fake-otp.js")).withTestEnclaveSigner(await importOriginal())
);

const ACCOUNTS = "https://accounts.test";
const VIEW: AccountView = {
  did: "did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa",
  email: "a@b.c",
  emailVerified: true,
  subOrganizationId: "so",
  walletAddress: "0x" + "ab".repeat(20),
  smartAccount: null,
};
const errBody = (code: string, message = "m") => ({ error: { code, message } });

function setup(handler: (url: string, init: RequestInit) => Promise<Response>) {
  const fetchImpl = router({ [ACCOUNTS]: handler });
  const cfg = cfgFor({
    accountsUrl: ACCOUNTS + "/",
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  const sent = () =>
    fetchImpl.mock.calls.map(([u, i]) => ({
      url: String(u),
      method: (i as RequestInit | undefined)?.method ?? "GET",
      headers: new Headers((i as RequestInit | undefined)?.headers),
      body:
        typeof (i as RequestInit | undefined)?.body === "string"
          ? JSON.parse((i as RequestInit).body as string)
          : undefined,
    }));
  return { cfg, fetchImpl, sent };
}

async function session(scopes: string[]): Promise<Session> {
  return {
    did: VIEW.did,
    token: "tok",
    expiresAt: new Date(Date.now() + 60_000),
    dpopKey: await generateDpopKey(),
    scopes,
  };
}

describe("createAccount", () => {
  // accounts src/models/v2/validations.ts (CreateAccountSchema) and src/models/v2/accounts.d.ts
  // (CreateAccountRequest), after the OTP v3 spec's contract 4. Top-level keys:
  const REQUEST_KEYS = [
    "email",
    "proof",
    "sessionPublicKey",
    "clientSignature",
    "passkey",
    "signingKey",
    "smartAccount",
  ];
  // signingKey -> { didKey, proof }
  // passkey -> { challenge, attestation: { credentialId, clientDataJson, attestationObject, transports } }
  // smartAccount -> { chain, coSigner? }
  // proof -> { codeId, verificationToken } | { idToken }
  // clientSignature -> { publicKey, scheme, message, signature }

  it("POSTs the exact schema shape to /api/v2/accounts without auth", async () => {
    const key = await WebCryptoP256Signer.generate();
    const enclave = fakeEnclave();
    const { cfg, sent } = setup(async (url, init) =>
      url.endsWith("/email-codes/verify")
        ? json({
            verificationToken: verificationToken(
              tokenClaims((await enclave.open(JSON.parse(init.body as string).encryptedOtpBundle)).public_key)
            ),
          })
        : json({ account: VIEW, session: "sess" }, 201)
    );
    const passkey = {
      challenge: "ch",
      attestation: {
        credentialId: "cid",
        clientDataJson: "cdj",
        attestationObject: "ao",
        transports: ["AUTHENTICATOR_TRANSPORT_INTERNAL" as const],
      },
    };
    const r = await createAccount(cfg, {
      email: "  A@B.C ",
      proof: { codeId: "id", code: "123456", encryptionTarget: enclave.encryptionTarget },
      passkey,
      signingKey: key,
      smartAccount: { chain: "POLYGON", coSigner: "0x" + "cd".repeat(20) },
    });
    expect(r).toEqual({ account: VIEW, session: "sess", sessionKey: r.sessionKey });
    const [verify, req] = sent();
    expect(verify!.url).toBe(`${ACCOUNTS}/api/v2/email-codes/verify`);
    expect(verify!.body).toEqual({ email: "  A@B.C ", codeId: "id", encryptedOtpBundle: expect.any(String) });
    expect(req!.url).toBe(`${ACCOUNTS}/api/v2/accounts`);
    expect(req!.method).toBe("POST");
    expect(req!.headers.get("authorization")).toBeNull();
    expect(req!.headers.get("dpop")).toBeNull();
    expect(req!.headers.get("content-type")).toBe("application/json");
    expect(Object.keys(req!.body).sort()).toEqual([...REQUEST_KEYS].sort());
    expect(req!.body.email).toBe("  A@B.C "); // the server normalizes; the proof signs the normalized form
    expect(Object.keys(req!.body.proof).sort()).toEqual(["codeId", "verificationToken"]);
    expect(req!.body.proof.codeId).toBe("id");
    expect(req!.body.sessionPublicKey).toBe(r.sessionKey!.publicKey);
    expect(Object.keys(req!.body.clientSignature).sort()).toEqual(["message", "publicKey", "scheme", "signature"]);
    expect(req!.body.passkey).toEqual(passkey);
    expect(Object.keys(req!.body.signingKey).sort()).toEqual(["didKey", "proof"].sort());
    expect(req!.body.signingKey.didKey).toBe(key.didKey);
    expect(req!.body.smartAccount).toEqual({
      chain: "POLYGON",
      coSigner: "0x" + "cd".repeat(20),
    });
  });

  it("builds a proof of possession over SIGNUP_POP_MESSAGE(trim+lowercase email, didKey)", async () => {
    const key = await WebCryptoP256Signer.generate();
    const { cfg, sent } = setup(async () => json({ account: VIEW }, 201));
    await createAccount(cfg, { email: "  Mixed@Case.IO ", signingKey: key });
    const sk = sent()[0]!.body.signingKey;
    const msg = new TextEncoder().encode(SIGNUP_POP_MESSAGE("mixed@case.io", key.didKey));
    expect(sk.proof).toMatch(/^[A-Za-z0-9_-]{86}$/); // 64 bytes, base64url, no padding
    expect(verifyOpSignature(msg, sk.proof, key.didKey)).toBe(true);
  });

  it("sends only what was given (no signingKey, no extras)", async () => {
    const { cfg, sent } = setup(async () => json({ account: VIEW }, 201));
    const r = await createAccount(cfg, {
      email: "a@b.c",
      proof: { idToken: "jwt" },
    });
    expect(r).toEqual({ account: VIEW });
    expect(sent()[0]!.body).toEqual({
      email: "a@b.c",
      proof: { idToken: "jwt" },
    });
  });

  it("refuses a Signer whose proof does not verify, sending nothing", async () => {
    const real = await WebCryptoP256Signer.generate();
    const other = await WebCryptoP256Signer.generate();
    const liar = {
      didKey: real.didKey,
      sign: (p: Uint8Array) => other.sign(p),
    };
    const { cfg, fetchImpl } = setup(async () => json({ account: VIEW }, 201));
    await expect(createAccount(cfg, { email: "a@b.c", signingKey: liar })).rejects.toMatchObject({
      name: "PolicyError",
      code: "proof_invalid",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("signs the proof once and sends that signature", async () => {
    const key = await WebCryptoP256Signer.generate();
    const sign = vi.spyOn(key, "sign");
    const { cfg, sent } = setup(async () => json({ account: VIEW }, 201));
    await createAccount(cfg, { email: "a@b.c", signingKey: key });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sent()[0]!.body.signingKey.proof).toBe(await sign.mock.results[0]!.value);
  });

  it("maps 409 to AccountsError conflict, message passed through", async () => {
    const { cfg } = setup(async () => json(errBody("conflict", "signup in progress"), 409));
    const e = await createAccount(cfg, { email: "a@b.c" }).catch((x: unknown) => x);
    expect(e).toMatchObject({
      name: "AccountsError",
      code: "conflict",
      status: 409,
    });
    expect((e as Error).message).toContain("signup in progress");
  });

  it("maps 409 link_required to LinkRequiredError (an AccountsError): claim with the SDK instead", async () => {
    const { cfg } = setup(async () => json(errBody("link_required", "claim with the SDK and PUT /api/v2/me/did"), 409));
    const e = await createAccount(cfg, { email: "a@b.c" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LinkRequiredError);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ name: "LinkRequiredError", code: "link_required", status: 409 });
    expect((e as Error).message).toBe("link_required: claim with the SDK and PUT /api/v2/me/did");
  });

  it("a conflict 409 is not LinkRequiredError, and link_required on another status is not either", async () => {
    for (const [code, status] of [
      ["conflict", 409],
      ["link_required", 400],
    ] as const) {
      const { cfg } = setup(async () => json(errBody(code), status));
      const e = await createAccount(cfg, { email: "a@b.c" }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(AccountsError);
      expect(e).not.toBeInstanceOf(LinkRequiredError);
    }
  });

  it("maps other failures to AccountsError with the envelope code", async () => {
    const { cfg } = setup(async () => json(errBody("rate_limited"), 429));
    await expect(createAccount(cfg, { email: "a@b.c" })).rejects.toMatchObject({
      name: "AccountsError",
      code: "rate_limited",
      status: 429,
    });
  });

  it("maps a rejected fetch to NetworkError", async () => {
    const cfg = cfgFor({
      fetchImpl: vi.fn().mockRejectedValue(new Error("offline")),
    });
    await expect(createAccount(cfg, { email: "a@b.c" })).rejects.toMatchObject({
      name: "NetworkError",
    });
  });

  it("rejects a 2xx body that is not an account", async () => {
    const { cfg } = setup(async () => json({ nope: 1 }, 201));
    await expect(createAccount(cfg, { email: "a@b.c" })).rejects.toMatchObject({
      name: "AccountsError",
      code: "invalid_response",
    });
  });
});

describe("createAccount with an email code: sealed on the device, then a token and a client signature", () => {
  const CODE = "620481";
  type Opts = { answer?: Record<string, unknown>; verify?: (token: string) => Response | undefined };
  function codeWorld(opts: Opts = {}) {
    const enclave = fakeEnclave();
    const opened: { otp_code: string; public_key: string }[] = [];
    const w = setup(async (url, init) => {
      if (url.endsWith("/email-codes/verify")) {
        const o = await enclave.open(JSON.parse(init.body as string).encryptedOtpBundle);
        opened.push(o);
        if (o.otp_code !== CODE) return json(errBody("invalid_code", "wrong code"), 401);
        const token = verificationToken(tokenClaims(o.public_key));
        return opts.verify?.(token) ?? json({ verificationToken: token });
      }
      return json(opts.answer ?? { account: VIEW, session: "sess" }, 201);
    });
    const proof = (code = CODE) => ({ codeId: "id", code, encryptionTarget: enclave.encryptionTarget });
    return { ...w, enclave, opened, proof };
  }
  const fixedKey = () => {
    const privateKey = "6b".repeat(32);
    return { privateKey, publicKey: bytesToHex(p256.getPublicKey(hexToBytes(privateKey), true)) };
  };

  it("verifies the sealed code first, then sends the token, the session key and the signature", async () => {
    const w = codeWorld();
    const r = await createAccount(w.cfg, { email: "a@b.c", proof: w.proof() });
    expect(w.sent().map((x) => x.url)).toEqual([
      `${ACCOUNTS}/api/v2/email-codes/verify`,
      `${ACCOUNTS}/api/v2/accounts`,
    ]);
    expect(w.opened).toEqual([{ otp_code: CODE, public_key: r.sessionKey!.publicKey }]);
    const body = w.sent()[1]!.body;
    const token = body.proof.verificationToken as string;
    expect(body).toEqual({
      email: "a@b.c",
      proof: { codeId: "id", verificationToken: token },
      sessionPublicKey: r.sessionKey!.publicKey,
      clientSignature: {
        publicKey: r.sessionKey!.publicKey,
        scheme: "CLIENT_SIGNATURE_SCHEME_API_P256",
        message: getClientSignatureMessageForLogin({
          verificationToken: token,
          sessionPublicKey: r.sessionKey!.publicKey,
        }).message,
        signature: expect.stringMatching(/^[0-9a-f]{128}$/),
      },
    });
    const sig = body.clientSignature;
    expect(
      p256.verify(hexToBytes(sig.signature), utf8ToBytes(sig.message), hexToBytes(r.sessionKey!.publicKey), {
        lowS: false,
      })
    ).toBe(true);
    expect(r).toEqual({ account: VIEW, session: "sess", sessionKey: r.sessionKey });
    expect(r).not.toHaveProperty("credentialBundle");
  });

  it("never sends the plain code", async () => {
    const w = codeWorld();
    await createAccount(w.cfg, { email: "a@b.c", proof: w.proof() });
    for (const { url, body } of w.sent()) {
      const { keys, strings } = jsonLeaves(body);
      expect(keys).not.toContain("code");
      expect(strings).not.toContain(CODE);
      expect(url).not.toContain(CODE);
    }
  });

  it("uses a given session key and signs as ApiKeyStamper.sign(message, SignatureFormat.Raw) does", async () => {
    const key = fixedKey();
    const w = codeWorld();
    const r = await createAccount(w.cfg, { email: "a@b.c", proof: w.proof(), sessionKey: key });
    expect(r.sessionKey).toEqual(key);
    expect(w.opened[0]!.public_key).toBe(key.publicKey);
    const sig = w.sent()[1]!.body.clientSignature;
    const stamper = new ApiKeyStamper({
      apiPublicKey: key.publicKey,
      apiPrivateKey: key.privateKey,
      runtimeOverride: "purejs",
    });
    expect(sig.signature).toBe(await stamper.sign(sig.message, SignatureFormat.Raw));
  });

  it("a wrong code is accounts' 401 from /email-codes/verify, and no account is created", async () => {
    const w = codeWorld();
    await expect(createAccount(w.cfg, { email: "a@b.c", proof: w.proof("111111") })).rejects.toMatchObject({
      name: "AccountsError",
      code: "invalid_code",
      status: 401,
    });
    expect(w.sent()).toHaveLength(1);
  });

  it("a Signer that fails proof of possession stops it before the code is verified", async () => {
    const real = await WebCryptoP256Signer.generate();
    const other = await WebCryptoP256Signer.generate();
    const liar = { didKey: real.didKey, sign: (p: Uint8Array) => other.sign(p) };
    const w = codeWorld();
    await expect(createAccount(w.cfg, { email: "a@b.c", proof: w.proof(), signingKey: liar })).rejects.toMatchObject({
      name: "PolicyError",
      code: "proof_invalid",
    });
    expect(w.fetchImpl).not.toHaveBeenCalled();
  });

  it("an encryption target Turnkey's enclave didn't sign is TurnkeyError encryption_target_invalid, nothing sent", async () => {
    const w = codeWorld();
    const forged = fakeEnclave(hexToBytes("c3".repeat(32))).encryptionTarget;
    const err = await createAccount(w.cfg, {
      email: "a@b.c",
      proof: { codeId: "id", code: CODE, encryptionTarget: forged },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TurnkeyError);
    expect(err).toMatchObject({ code: "encryption_target_invalid" });
    expect(w.fetchImpl).not.toHaveBeenCalled();
  });

  it("a token bound to another key is AccountsError invalid_response, and no account is created", async () => {
    const other = bytesToHex(p256.getPublicKey(hexToBytes("44".repeat(32)), true));
    const w = codeWorld({ verify: () => json({ verificationToken: verificationToken(tokenClaims(other)) }) });
    await expect(createAccount(w.cfg, { email: "a@b.c", proof: w.proof() })).rejects.toMatchObject({
      name: "AccountsError",
      code: "invalid_response",
    });
    expect(w.sent()).toHaveLength(1);
  });

  it("an answer without a session is the account alone (an idempotent repeat may not make one)", async () => {
    const w = codeWorld({ answer: { account: VIEW } });
    expect(await createAccount(w.cfg, { email: "a@b.c", proof: w.proof() })).toEqual({ account: VIEW });
  });

  it("an id token proof sends no session key or signature, and verifies nothing", async () => {
    const w = codeWorld();
    const r = await createAccount(w.cfg, { email: "a@b.c", proof: { idToken: "jwt" }, sessionKey: fixedKey() });
    expect(w.sent().map((x) => x.url)).toEqual([`${ACCOUNTS}/api/v2/accounts`]);
    expect(w.sent()[0]!.body).toEqual({ email: "a@b.c", proof: { idToken: "jwt" } });
    expect(r).toEqual({ account: VIEW, session: "sess" });
  });

  it("the types: a code proof needs its encryptionTarget, and sessionPublicKey is gone", () => {
    const ok: CreateAccountInput = { email: "a", proof: { codeId: "c", code: "1", encryptionTarget: "t" } };
    // @ts-expect-error the code is sealed to the target: { codeId, code } alone is not a proof
    const noTarget: CreateAccountInput = { email: "a", proof: { codeId: "c", code: "1" } };
    // @ts-expect-error the session key is a key pair now (sessionKey), not a public key
    const oldKey: CreateAccountInput = { email: "a", sessionPublicKey: "pk" };
    expect([ok, noTarget, oldKey]).toHaveLength(3);
  });
});

describe("a 2xx body of the wrong shape is invalid_response, with the status", () => {
  const raw = (body: string, status: number) => async () =>
    new Response(body, {
      status,
      headers: { "content-type": "application/json" },
    });
  const helpers: [
    string,
    number,
    Record<string, unknown>,
    (cfg: ReturnType<typeof setup>["cfg"]) => Promise<unknown>,
  ][] = [
    ["createAccount", 201, { account: VIEW }, (cfg) => createAccount(cfg, { email: "a@b.c" })],
    [
      "getMe",
      200,
      VIEW as unknown as Record<string, unknown>,
      async (cfg) => getMe(cfg, { session: await session(["read"]) }),
    ],
    ["lookupByWallet", 200, { did: VIEW.did }, (cfg) => lookupByWallet(cfg, { address: "0x" + "ab".repeat(20) })],
  ];
  for (const [name, status, good, call] of helpers) {
    it.each([
      ["not JSON", "<html>"],
      ["an array", JSON.stringify([good])],
      ["null", "null"],
      ["an object without the fields", JSON.stringify({ nope: 1 })],
    ])(`${name}: %s`, async (_n, body) => {
      const { cfg } = setup(raw(body, status));
      await expect(call(cfg)).rejects.toMatchObject({
        name: "AccountsError",
        code: "invalid_response",
        status,
      });
    });
    it(`${name}: the expected body still passes`, async () => {
      const { cfg } = setup(raw(JSON.stringify(good), status));
      await expect(call(cfg)).resolves.toBeDefined();
    });
  }
});

describe("createAccount passkey transports", () => {
  it("the server's transport list excludes SMART_CARD, and the types say so", () => {
    const att = {
      credentialId: "c",
      clientDataJson: "d",
      attestationObject: "a",
    };
    const ok: CreateAccountInput["passkey"] = {
      challenge: "x",
      attestation: { ...att, transports: ["AUTHENTICATOR_TRANSPORT_HYBRID"] },
    };
    const bad: CreateAccountInput["passkey"] = {
      challenge: "x",
      attestation: {
        ...att,
        // @ts-expect-error accounts' TRANSPORTS has no AUTHENTICATOR_TRANSPORT_SMART_CARD
        transports: ["AUTHENTICATOR_TRANSPORT_SMART_CARD"],
      },
    };
    expect([ok, bad]).toHaveLength(2);
  });
});

describe("getMe", () => {
  // accounts: GET /api/v2/me (scope read) -> AccountView
  // src/services/v2/signup.service.ts:45-52, did, email, emailVerified,
  // subOrganizationId, walletAddress, smartAccount
  it("GETs /api/v2/me with DPoP auth and returns the view", async () => {
    const { cfg, sent } = setup(async () => json(VIEW));
    expect(await getMe(cfg, { session: await session(["read"]) })).toEqual(VIEW);
    const [req] = sent();
    expect(req!.url).toBe(`${ACCOUNTS}/api/v2/me`);
    expect(req!.method).toBe("GET");
    expect(req!.headers.get("authorization")).toBe("DPoP tok");
    expect(req!.headers.get("dpop")).toBeTruthy();
  });

  it("returns null on 404 not_found", async () => {
    const { cfg } = setup(async () => json(errBody("not_found"), 404));
    expect(await getMe(cfg, { session: await session(["read"]) })).toBeNull();
  });

  it("a 404 without the accounts envelope is an error, not null", async () => {
    const { cfg } = setup(async () => new Response("nope", { status: 404 }));
    await expect(getMe(cfg, { session: await session(["read"]) })).rejects.toMatchObject({
      name: "AccountsError",
      status: 404,
    });
  });

  it("fails fast without the read scope", async () => {
    const { cfg, fetchImpl } = setup(async () => json(VIEW));
    await expect(getMe(cfg, { session: await session(["write"]) })).rejects.toMatchObject({
      name: "UsageError",
      code: "scope_missing",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps other failures to AccountsError", async () => {
    const { cfg } = setup(async () => json(errBody("unauthenticated"), 401));
    await expect(getMe(cfg, { session: await session(["read"]) })).rejects.toMatchObject({
      code: "unauthenticated",
      status: 401,
    });
  });
});

describe("recordSignIn", () => {
  // accounts src/app/api/v2/me/sign-ins/route.ts (204, 404 for a DID no account has) and
  // src/models/v2/validations.ts (MeSignInSchema = SignInNoticeRequestSchema.strict()).
  const DEVICE_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64url");

  it("POSTs exactly { deviceKey } to /api/v2/me/sign-ins and resolves on 204", async () => {
    const { cfg, sent } = setup(async () => new Response(null, { status: 204 }));
    await expect(
      recordSignIn(cfg, {
        session: await session(["write"]),
        deviceKey: DEVICE_KEY,
      })
    ).resolves.toBeUndefined();
    const [req] = sent();
    expect(req!.url).toBe(`${ACCOUNTS}/api/v2/me/sign-ins`);
    expect(req!.method).toBe("POST");
    expect(req!.headers.get("authorization")).toBe("DPoP tok");
    expect(req!.headers.get("content-type")).toBe("application/json");
    expect(req!.body).toEqual({ deviceKey: DEVICE_KEY });
  });

  it.each(["en", "es", "ja"] as const)("sends language %s when given", async (language) => {
    const { cfg, sent } = setup(async () => new Response(null, { status: 204 }));
    await recordSignIn(cfg, { session: await session(["write"]), deviceKey: DEVICE_KEY, language });
    expect(sent()[0]!.body).toEqual({ deviceKey: DEVICE_KEY, language });
  });

  it("sends nothing but deviceKey and language (the body is strict)", async () => {
    const { cfg, sent } = setup(async () => new Response(null, { status: 204 }));
    const args = { session: await session(["write"]), deviceKey: DEVICE_KEY, extra: "x" };
    await recordSignIn(cfg, args);
    expect(sent()[0]!.body).toEqual({ deviceKey: DEVICE_KEY });
  });

  it.each([
    ["16 bytes (22 characters)", "A".repeat(22)],
    ["48 bytes (64 characters)", "_-".repeat(32)],
  ])("takes a deviceKey of %s", async (_n, deviceKey) => {
    const { cfg } = setup(async () => new Response(null, { status: 204 }));
    await expect(recordSignIn(cfg, { session: await session(["write"]), deviceKey })).resolves.toBeUndefined();
  });

  it.each([
    ["a did:key", "did:key:zDnaerDaTF5BXEavCrfRZEk316dpbLsfPDZ3WJ5hRTPFU2169"],
    ["15 bytes (21 characters)", "A".repeat(21)],
    ["more than 48 bytes (65 characters)", "A".repeat(65)],
    ["padded base64", "A".repeat(22) + "=="],
    ["standard base64", "+/" + "A".repeat(22)],
    ["empty", ""],
  ])("refuses a deviceKey that is %s before any request", async (_n, deviceKey) => {
    const { cfg, fetchImpl } = setup(async () => new Response(null, { status: 204 }));
    await expect(recordSignIn(cfg, { session: await session(["write"]), deviceKey })).rejects.toMatchObject({
      name: "UsageError",
      code: "device_key_invalid",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a language accounts does not take, before any request", async () => {
    const { cfg, fetchImpl } = setup(async () => new Response(null, { status: 204 }));
    await expect(
      recordSignIn(cfg, {
        session: await session(["write"]),
        deviceKey: DEVICE_KEY,
        language: "fr" as "en",
      })
    ).rejects.toMatchObject({ name: "UsageError", code: "language_invalid" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails fast without the write scope", async () => {
    const { cfg, fetchImpl } = setup(async () => new Response(null, { status: 204 }));
    await expect(
      recordSignIn(cfg, {
        session: await session(["read"]),
        deviceKey: DEVICE_KEY,
      })
    ).rejects.toMatchObject({ name: "UsageError", code: "scope_missing" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [404, "not_found"],
    [400, "bad_request"],
    [429, "rate_limited"],
  ])("maps a %s to AccountsError %s", async (status, code) => {
    const { cfg } = setup(async () => json(errBody(code), status));
    await expect(
      recordSignIn(cfg, {
        session: await session(["write"]),
        deviceKey: DEVICE_KEY,
      })
    ).rejects.toMatchObject({ name: "AccountsError", code, status });
  });
});

describe("lookupByWallet", () => {
  // accounts src/app/api/v2/accounts/by-wallet/[address]/route.ts:7 (ADDRESS_RE),
  // :27-33 (404 not_found), :34 (200 body { did })
  const ADDR = "0x" + "aB".repeat(20);

  it("GETs by-wallet/{address} without auth and returns the did", async () => {
    const { cfg, sent } = setup(async () => json({ did: VIEW.did }));
    expect(await lookupByWallet(cfg, { address: ADDR })).toBe(VIEW.did);
    const [req] = sent();
    expect(req!.url).toBe(`${ACCOUNTS}/api/v2/accounts/by-wallet/${ADDR}`);
    expect(req!.method).toBe("GET");
    expect(req!.headers.get("authorization")).toBeNull();
  });

  it("returns null on 404", async () => {
    const { cfg } = setup(async () => json(errBody("not_found"), 404));
    expect(await lookupByWallet(cfg, { address: ADDR })).toBeNull();
  });

  it.each(["0x123", "ab".repeat(20), "0x" + "g".repeat(40), "0x" + "a".repeat(41)])(
    "rejects %s before any request",
    async (bad) => {
      const { cfg, fetchImpl } = setup(async () => json({ did: VIEW.did }));
      await expect(lookupByWallet(cfg, { address: bad })).rejects.toMatchObject({
        name: "UsageError",
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it("maps other failures to AccountsError", async () => {
    const { cfg } = setup(async () => json(errBody("rate_limited"), 429));
    await expect(lookupByWallet(cfg, { address: ADDR })).rejects.toMatchObject({
      code: "rate_limited",
    });
  });
});
