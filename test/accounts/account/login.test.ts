import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { ApiKeyStamper, SignatureFormat } from "@turnkey/api-key-stamper";
import { getClientSignatureMessageForLogin } from "@turnkey/core";
import type { TurnkeyClient } from "@turnkey/http";
import { inspect } from "node:util";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  type EmailLoginResult,
  loginWithEmail,
  loginWithPasskey,
  requestEmailCode,
} from "../../../src/accounts/account/login.js";
import type { SessionKeyPair } from "../../../src/accounts/account/otp.js";
import { signUpWithEmail } from "../../../src/accounts/account/session-account.js";
import type { SdkConfig } from "../../../src/accounts/config.js";
import { AccountsError, NetworkError, NoAccountError, TurnkeyError, UsageError } from "../../../src/accounts/errors.js";
import { fakeEnclave, jsonLeaves, tokenClaims, verificationToken } from "../fake-otp.js";

// Turnkey's enclave signs encryption targets with a key tests can't use: check them against
// the test enclave's key instead.
vi.mock("@turnkey/crypto", async (importOriginal) =>
  (await import("../fake-otp.js")).withTestEnclaveSigner(await importOriginal())
);

const base: SdkConfig = {
  accountsUrl: "https://accounts.test/",
  dauthUrl: "https://dauth.test",
  directoryUrl: "https://dir.test",
  turnkeyParentOrgId: "parent",
  rpcUrls: {},
};
const withFetch = (f: unknown): SdkConfig => ({
  ...base,
  fetchImpl: f as typeof fetch,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const wallet = "0x1111111111111111111111111111111111111111";

function tk() {
  const getWhoami = vi.fn(async () => ({ organizationId: "sub", userId: "u" }));
  const getWalletAccounts = vi.fn(async () => ({
    accounts: [
      {
        addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        path: "m/44'/60'/0'/0/1",
        address: "0xother",
      },
      {
        addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        path: "m/44'/60'/0'/0/0",
        address: wallet,
      },
    ],
  }));
  return {
    getWhoami,
    getWalletAccounts,
    c: { getWhoami, getWalletAccounts } as unknown as TurnkeyClient,
  };
}

describe("loginWithPasskey", () => {
  it("resolves sub-org, wallet and DID", async () => {
    const { c, getWhoami, getWalletAccounts } = tk();
    const f = vi.fn((url: string) => Promise.resolve(json({ did: "did:dimo:x", url })));
    const r = await loginWithPasskey(withFetch(f), { turnkey: c });
    expect(getWhoami).toHaveBeenCalledWith({ organizationId: "parent" });
    expect(getWalletAccounts).toHaveBeenCalledWith({
      organizationId: "sub",
      paginationOptions: { limit: "100" },
    });
    expect(f.mock.calls[0]![0]).toBe(`https://accounts.test/api/v2/accounts/by-wallet/${wallet}`);
    expect(r).toEqual({
      subOrganizationId: "sub",
      walletAddress: wallet,
      did: "did:dimo:x",
    });
  });
  it("finds the wallet's account on the second page of the sub-org's accounts", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({
      walletAccountId: `f${i}`,
      addressFormat: "ADDRESS_FORMAT_ETHEREUM",
      path: `m/44'/60'/1'/0/${i}`,
      address: `0x${i.toString(16).padStart(40, "0")}`,
    }));
    const own = {
      walletAccountId: "own",
      addressFormat: "ADDRESS_FORMAT_ETHEREUM",
      path: "m/44'/60'/0'/0/0",
      address: wallet,
    };
    const getWalletAccounts = vi.fn(async (i: { paginationOptions?: { after?: string } }) => ({
      accounts: i.paginationOptions?.after ? [own] : filler,
    }));
    const getWhoami = vi.fn(async () => ({ organizationId: "sub", userId: "u" }));
    const c = { getWhoami, getWalletAccounts } as unknown as TurnkeyClient;
    const f = vi.fn(() => Promise.resolve(json({ did: "did:dimo:x" })));
    const r = await loginWithPasskey(withFetch(f), { turnkey: c });
    expect(r.walletAddress).toBe(wallet);
    expect(getWalletAccounts).toHaveBeenCalledTimes(2);
  });
  it("returns did null when lookup 404s", async () => {
    const { c } = tk();
    const f = vi.fn(async () => json({ error: { code: "not_found", message: "no" } }, 404));
    const r = await loginWithPasskey(withFetch(f), { turnkey: c });
    expect(r.did).toBeNull();
  });
  it("a 404 without accounts' not_found envelope is an error, not 'no DID'", async () => {
    const { c } = tk();
    const f = vi.fn(async () => new Response("<html>nope</html>", { status: 404 }));
    await expect(loginWithPasskey(withFetch(f), { turnkey: c })).rejects.toMatchObject({
      name: "AccountsError",
      status: 404,
    });
  });
  it("maps other lookup errors to AccountsError", async () => {
    const { c } = tk();
    const f = vi.fn(async () => json({ error: { code: "boom", message: "bad" } }, 500));
    await expect(loginWithPasskey(withFetch(f), { turnkey: c })).rejects.toMatchObject({
      code: "boom",
      status: 500,
      message: "boom: bad",
    });
  });
});

describe("loginWithPasskey ambiguity", () => {
  it("throws when several accounts match the wallet path", async () => {
    const { c, getWalletAccounts } = tk();
    const acc = {
      addressFormat: "ADDRESS_FORMAT_ETHEREUM",
      path: "m/44'/60'/0'/0/0",
    };
    getWalletAccounts.mockResolvedValue({
      accounts: [
        { ...acc, address: "0xa" },
        { ...acc, address: "0xb" },
      ],
    } as never);
    const e = await loginWithPasskey(base, { turnkey: c }).catch((x) => x);
    expect(e).toBeInstanceOf(TurnkeyError);
    expect(e.code).toBe("wallet_ambiguous");
    expect(e.message).toMatch(/multiple Ethereum/);
  });
});

// R7-F7: accounts names every org's Turnkey sub-org "DIMO org <uuid>" (orgs spec §3), with an
// org-root wallet at the same path as a person's. A browser can offer the org passkey at login
// (same RP), and logging in there would look like an account without a DID.
describe("loginWithPasskey refuses an org's sub-organization (R7-F7)", () => {
  const ORG_NAME = "DIMO org 0f8b7c1e-3a2d-4c5b-9e6f-7a8b9c0d1e2f";

  it("throws TurnkeyError org_sub_org right after whoami: no wallet read, no accounts call", async () => {
    const { c, getWhoami, getWalletAccounts } = tk();
    getWhoami.mockResolvedValue({ organizationId: "org-sub", organizationName: ORG_NAME, userId: "u" } as never);
    const f = vi.fn(async () => json({ did: "did:dimo:x" }));
    const e = await loginWithPasskey(withFetch(f), { turnkey: c }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TurnkeyError);
    expect(e).toMatchObject({ code: "org_sub_org" });
    expect((e as Error).message).toContain("org-sub");
    expect(getWalletAccounts).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses any name with the prefix, not only the exact form accounts makes", async () => {
    const { c, getWhoami } = tk();
    getWhoami.mockResolvedValue({ organizationId: "org-sub", organizationName: "DIMO org x", userId: "u" } as never);
    await expect(loginWithPasskey(base, { turnkey: c })).rejects.toMatchObject({ code: "org_sub_org" });
  });

  // The check guards against picking the wrong passkey; it is not a security boundary, and
  // a whoami without the name (a test double, an older API) logs in as before.
  it("a whoami with no organizationName logs in", async () => {
    const { c, getWhoami } = tk();
    getWhoami.mockResolvedValue({ organizationId: "sub", userId: "u", username: "a@b.c" } as never);
    const f = vi.fn(async () => json({ did: "did:dimo:x" }));
    const r = await loginWithPasskey(withFetch(f), { turnkey: c });
    expect(r).toEqual({ subOrganizationId: "sub", walletAddress: wallet, did: "did:dimo:x" });
  });

  it.each(["DIMO a@b.c", "DIMO org@example.com", "DIMO organisation@example.com", "dimo org x", ""])(
    "a person's sub-org named %j logs in as before",
    async (organizationName) => {
      const { c, getWhoami } = tk();
      getWhoami.mockResolvedValue({ organizationId: "sub", organizationName, userId: "u" } as never);
      const f = vi.fn(async () => json({ did: "did:dimo:x" }));
      const r = await loginWithPasskey(withFetch(f), { turnkey: c });
      expect(r).toEqual({ subOrganizationId: "sub", walletAddress: wallet, did: "did:dimo:x" });
    }
  );
});

describe("requestEmailCode", () => {
  const target = fakeEnclave().encryptionTarget;

  it("POSTs { email } to /api/v2/email-codes and returns { codeId, encryptionTarget }", async () => {
    const f = vi.fn(async () => json({ codeId: "c1", encryptionTarget: target }, 202));
    expect(await requestEmailCode(withFetch(f), { email: "a@b.c" })).toEqual({
      codeId: "c1",
      encryptionTarget: target,
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://accounts.test/api/v2/email-codes");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ email: "a@b.c" });
  });

  it("sends the channel when given", async () => {
    const f = vi.fn(async () => json({ codeId: "c1", encryptionTarget: target }, 202));
    await requestEmailCode(withFetch(f), { email: "a@b.c", channel: "sms" });
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({
      email: "a@b.c",
      channel: "sms",
    });
  });

  it("returns only codeId and encryptionTarget", async () => {
    const f = vi.fn(async () => json({ codeId: "c1", encryptionTarget: target, extra: 1 }, 202));
    expect(await requestEmailCode(withFetch(f), { email: "a@b.c" })).toEqual({
      codeId: "c1",
      encryptionTarget: target,
    });
  });

  it("throws AccountsError built from the error body", async () => {
    const f = vi.fn(async () => json({ error: { code: "rate_limited", message: "slow down" } }, 429));
    const err = await requestEmailCode(withFetch(f), { email: "a@b.c" }).catch((e) => e);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err).toMatchObject({ code: "rate_limited", status: 429 });
    expect(err.message).toBe("rate_limited: slow down");
  });

  it("tolerates a non-JSON error body", async () => {
    const f = vi.fn(async () => new Response("oops", { status: 502 }));
    const err = await requestEmailCode(withFetch(f), { email: "a@b.c" }).catch((e) => e);
    expect(err).toMatchObject({ code: "unknown_error", status: 502 });
  });

  it.each([
    ["not JSON", () => new Response("<html>", { status: 202 })],
    ["the wrong shape", () => json({ id: 1 }, 202)],
    ["without encryptionTarget (an older accounts)", () => json({ codeId: "c1" }, 202)],
    ["with a non-string encryptionTarget", () => json({ codeId: "c1", encryptionTarget: {} }, 202)],
  ])("a 2xx that is %s is AccountsError invalid_response", async (_n, res) => {
    const err = await requestEmailCode(
      withFetch(async () => res()),
      { email: "a@b.c" }
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err.code).toBe("invalid_response");
  });

  it("wraps a fetch rejection in NetworkError", async () => {
    const boom = new TypeError("fetch failed");
    const err = await requestEmailCode(
      withFetch(async () => {
        throw boom;
      }),
      { email: "a@b.c" }
    ).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.service).toBe("accounts");
    expect(err.cause).toBe(boom);
  });
});

const CODE = "493817";
const loginAnswer = (over: Record<string, unknown> = {}) => ({
  subOrganizationId: "sub",
  walletAddress: wallet,
  did: "did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa",
  session: "session.jwt.value",
  emailVerified: true,
  otherCredentials: false,
  ...over,
});

type Sent = { url: string; body: Record<string, unknown> };

/**
 * accounts plus Turnkey's OTP enclave: /email-codes hands out the target, /email-codes/verify
 * opens the sealed bundle and answers a token bound to the key sealed in it, /login/email
 * answers `answer` (override any step with `over`).
 */
function world(
  opts: {
    answer?: Record<string, unknown>;
    verify?: (body: Record<string, unknown>, token: string) => Response | undefined;
    login?: (body: Record<string, unknown>) => Response | undefined;
  } = {}
) {
  const enclave = fakeEnclave();
  const sent: Sent[] = [];
  const opened: { otp_code: string; public_key: string }[] = [];
  const f = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    sent.push({ url, body });
    const path = url.replace("https://accounts.test", "");
    if (path === "/api/v2/email-codes") return json({ codeId: "c1", encryptionTarget: enclave.encryptionTarget }, 202);
    if (path === "/api/v2/email-codes/verify") {
      const o = await enclave.open(body.encryptedOtpBundle as string);
      opened.push(o);
      if (o.otp_code !== CODE) return json({ error: { code: "invalid_code", message: "wrong code" } }, 401);
      const token = verificationToken(tokenClaims(o.public_key));
      return opts.verify?.(body, token) ?? json({ verificationToken: token });
    }
    if (path === "/api/v2/login/email") return opts.login?.(body) ?? json(opts.answer ?? loginAnswer());
    throw new Error(`unexpected ${url}`);
  });
  return { cfg: withFetch(f), f, sent, opened, enclave };
}

const login = async (w: ReturnType<typeof world>, over: { code?: string; sessionKey?: SessionKeyPair } = {}) =>
  loginWithEmail(w.cfg, {
    email: "a@b.c",
    codeId: "c1",
    code: over.code ?? CODE,
    encryptionTarget: w.enclave.encryptionTarget,
    ...(over.sessionKey ? { sessionKey: over.sessionKey } : {}),
  });

const fixedKey = (): SessionKeyPair => {
  const privateKey = "5a".repeat(32);
  return { privateKey, publicKey: bytesToHex(p256.getPublicKey(hexToBytes(privateKey), true)) };
};

describe("loginWithEmail: the code is sealed on the device, and the login signed with the session key", () => {
  it("seals the code and the session key to the enclave, and posts only the bundle to /email-codes/verify", async () => {
    const w = world();
    const r = await login(w);
    expect(w.sent.map((s) => s.url)).toEqual([
      "https://accounts.test/api/v2/email-codes/verify",
      "https://accounts.test/api/v2/login/email",
    ]);
    const verify = w.sent[0]!.body;
    expect(Object.keys(verify).sort()).toEqual(["codeId", "email", "encryptedOtpBundle"]);
    expect(verify).toMatchObject({ email: "a@b.c", codeId: "c1" });
    expect(w.opened).toEqual([{ otp_code: CODE, public_key: r.sessionKey.publicKey }]);
  });

  it("never sends the plain code: no request has a code field or a value equal to it", async () => {
    const w = world();
    await login(w);
    for (const { url, body } of w.sent) {
      const { keys, strings } = jsonLeaves(body);
      expect(keys).not.toContain("code");
      expect(strings).not.toContain(CODE);
      expect(url).not.toContain(CODE);
    }
    for (const [, init] of w.f.mock.calls as unknown as [string, RequestInit][]) {
      expect(new Headers(init.headers).get("authorization")).toBeNull();
    }
  });

  it("posts the token, the session key and a client signature by the token's key to /login/email", async () => {
    const w = world();
    const r = await login(w);
    const body = w.sent[1]!.body;
    expect(Object.keys(body).sort()).toEqual([
      "clientSignature",
      "codeId",
      "email",
      "sessionPublicKey",
      "verificationToken",
    ]);
    const token = body.verificationToken as string;
    expect(body).toMatchObject({ email: "a@b.c", codeId: "c1", sessionPublicKey: r.sessionKey.publicKey });
    const sig = body.clientSignature as Record<string, string>;
    expect(Object.keys(sig).sort()).toEqual(["message", "publicKey", "scheme", "signature"]);
    expect(sig.scheme).toBe("CLIENT_SIGNATURE_SCHEME_API_P256");
    expect(sig.publicKey).toBe(r.sessionKey.publicKey); // the token's public_key
    expect(sig.message).toBe(
      getClientSignatureMessageForLogin({ verificationToken: token, sessionPublicKey: r.sessionKey.publicKey }).message
    );
    expect(sig.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(
      p256.verify(hexToBytes(sig.signature!), utf8ToBytes(sig.message!), hexToBytes(r.sessionKey.publicKey), {
        lowS: false,
      })
    ).toBe(true);
  });

  it("sends the device key to /login/email when given, and only there", async () => {
    const w = world();
    const deviceKey = "k".repeat(22);
    const args = { email: "a@b.c", codeId: "c1", code: CODE, encryptionTarget: w.enclave.encryptionTarget };
    await loginWithEmail(w.cfg, { ...args, deviceKey });
    expect(w.sent.map((s) => s.body.deviceKey)).toEqual([undefined, deviceKey]);
    await loginWithEmail(w.cfg, { ...args, deviceKey: undefined });
    expect(w.sent[3]!.body).not.toHaveProperty("deviceKey");
  });

  it("returns accounts' answer with session, plus the session key it used (a fresh P-256 pair by default)", async () => {
    const w = world();
    const r = await login(w);
    expect(r).toEqual({ ...loginAnswer(), sessionKey: r.sessionKey });
    expect(r).not.toHaveProperty("credentialBundle");
    expect(r.sessionKey.privateKey).toMatch(/^[0-9a-f]{64}$/);
    expect(r.sessionKey.publicKey).toBe(bytesToHex(p256.getPublicKey(hexToBytes(r.sessionKey.privateKey), true)));
    expectTypeOf(r.session).toEqualTypeOf<string>();
    expectTypeOf(r).toMatchTypeOf<EmailLoginResult>();
    const again = await login(world());
    expect(again.sessionKey.privateKey).not.toBe(r.sessionKey.privateKey);
  });

  it("uses a given session key, and signs as ApiKeyStamper.sign(message, SignatureFormat.Raw) does", async () => {
    const key = fixedKey();
    const w = world();
    const r = await login(w, { sessionKey: key });
    expect(r.sessionKey).toEqual(key);
    expect(w.opened[0]!.public_key).toBe(key.publicKey);
    const sig = w.sent[1]!.body.clientSignature as Record<string, string>;
    const stamper = new ApiKeyStamper({
      apiPublicKey: key.publicKey,
      apiPrivateKey: key.privateKey,
      runtimeOverride: "purejs",
    });
    expect(sig.signature).toBe(await stamper.sign(sig.message!, SignatureFormat.Raw));
  });

  it("refuses a session key whose public key is another key's, before sending anything", async () => {
    const w = world();
    const err = await login(w, { sessionKey: { ...fixedKey(), publicKey: "02" + "11".repeat(32) } }).catch((e) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect(err).toMatchObject({ code: "key_pair_invalid" });
    expect(w.f).not.toHaveBeenCalled();
  });

  it("loginWithEmail maps 404 not_found to NoAccountError (an AccountsError), and other errors stay as they are", async () => {
    const w = world({
      login: () => json({ error: { code: "not_found", message: "no account for this email" } }, 404),
    });
    const err = await login(w).catch((e) => e);
    expect(err).toBeInstanceOf(NoAccountError);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err).toMatchObject({ code: "not_found", status: 404, name: "NoAccountError" });
    const other = await login(world({ login: () => json({ error: { code: "not_found", message: "x" } }, 410) })).catch(
      (e) => e
    );
    expect(other).not.toBeInstanceOf(NoAccountError);
    const plain = await login(
      world({ login: () => json({ error: { code: "unauthenticated", message: "x" } }, 401) })
    ).catch((e) => e);
    expect(plain).not.toBeInstanceOf(NoAccountError);
    expect(plain).toMatchObject({ code: "unauthenticated", status: 401 });
  });

  it("loginWithEmail's NoAccountError carries the proof it sent", async () => {
    const w = world({
      login: () => json({ error: { code: "not_found", message: "no account for this email" } }, 404),
    });
    const key = fixedKey();
    const err = await login(w, { sessionKey: key }).catch((e) => e);
    expect(err).toBeInstanceOf(NoAccountError);
    const sentBody = w.sent.find((s) => s.url.endsWith("/api/v2/login/email"))!.body;
    expect(err.proof).toEqual({
      verificationToken: sentBody.verificationToken,
      clientSignature: sentBody.clientSignature,
      sessionKey: key,
    });
    expect(err.proof.clientSignature.publicKey).toBe(sentBody.sessionPublicKey);
  });

  it("NoAccountError keeps the proof off its serialized surface, but err.proof still works", async () => {
    const w = world({
      login: () => json({ error: { code: "not_found", message: "no account for this email" } }, 404),
    });
    const key = fixedKey();
    const err = (await login(w, { sessionKey: key }).catch((e) => e)) as NoAccountError;
    const secrets = [key.privateKey, err.proof.verificationToken, err.proof.clientSignature.signature];
    expect(secrets.every((x) => x.length > 10)).toBe(true);
    const surfaces = [
      JSON.stringify(err),
      JSON.stringify(Object.keys(err)),
      JSON.stringify({ ...err }),
      JSON.stringify(Object.getOwnPropertyNames({ ...err })),
      inspect(err, { depth: 10, showHidden: false }),
      inspect({ wrapped: err }, { depth: 10 }),
      String(err),
    ];
    for (const out of surfaces) for (const secret of secrets) expect(out).not.toContain(secret);
    expect(Object.keys(err)).not.toContain("proof");
    expect(Object.getOwnPropertyDescriptor(err, "proof")).toMatchObject({ enumerable: false, writable: false });
    expect(err.proof.sessionKey).toEqual(key);
    // AccountsError's own fields are unaffected
    expect(err).toMatchObject({ code: "not_found", status: 404, name: "NoAccountError" });
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({ code: "not_found", status: 404, name: "NoAccountError" });
    expect(inspect(err)).toContain("no account for this email");
  });

  it("signUpWithEmail accepts NoAccountError.proof: 404, then a sign-up with the same token, signed by the same key", async () => {
    const enclave = fakeEnclave();
    const sent: Sent[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      sent.push({ url, body });
      const path = url.replace("https://accounts.test", "");
      if (path === "/api/v2/email-codes/verify") {
        const o = await enclave.open(body.encryptedOtpBundle as string);
        return json({ verificationToken: verificationToken(tokenClaims(o.public_key)) });
      }
      if (path === "/api/v2/login/email") return json({ error: { code: "not_found", message: "no account" } }, 404);
      if (path === "/api/v2/accounts") return json({ account: { did: null, email: "a@b.c" }, session: "s.jwt" }, 201);
      throw new Error(`unexpected ${url}`);
    });
    const cfg = withFetch(f);
    const key = fixedKey();
    const err = await loginWithEmail(cfg, {
      email: "a@b.c",
      codeId: "c1",
      code: CODE,
      encryptionTarget: enclave.encryptionTarget,
      sessionKey: key,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(NoAccountError);
    await signUpWithEmail(cfg, { email: "a@b.c", codeId: "c1", proof: (err as NoAccountError).proof }).catch((e) => e);
    expect(sent.filter((s) => s.url.endsWith("/email-codes/verify"))).toHaveLength(1);
    const signup = sent.find((s) => s.url.endsWith("/api/v2/accounts"))!.body as {
      proof: { codeId: string; verificationToken: string };
      sessionPublicKey: string;
      signupSignature: { publicKey: string; message: string; signature: string };
    };
    const loginBody = sent.find((s) => s.url.endsWith("/api/v2/login/email"))!.body;
    expect(signup.proof).toEqual({ codeId: "c1", verificationToken: loginBody.verificationToken });
    expect(signup.sessionPublicKey).toBe(key.publicKey);
    expect(signup.signupSignature.publicKey).toBe(key.publicKey);
    expect(
      p256.verify(
        hexToBytes(signup.signupSignature.signature),
        utf8ToBytes(signup.signupSignature.message),
        hexToBytes(key.publicKey),
        { lowS: false }
      )
    ).toBe(true);
  });

  it("a wrong code is accounts' 401, and nothing is sent to /login/email", async () => {
    const w = world();
    const err = await login(w, { code: "000000" }).catch((e) => e);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err).toMatchObject({ code: "invalid_code", status: 401 });
    expect(w.sent.map((s) => s.url)).toEqual(["https://accounts.test/api/v2/email-codes/verify"]);
  });

  it("an encryption target not signed by Turnkey's enclave is TurnkeyError encryption_target_invalid, nothing sent", async () => {
    const w = world();
    const forged = fakeEnclave(hexToBytes("b2".repeat(32))).encryptionTarget;
    for (const encryptionTarget of [forged, "not json", JSON.stringify({ data: "00" })]) {
      const err = await loginWithEmail(w.cfg, { email: "a@b.c", codeId: "c1", code: CODE, encryptionTarget }).catch(
        (e) => e
      );
      expect(err).toBeInstanceOf(TurnkeyError);
      expect(err).toMatchObject({ code: "encryption_target_invalid" });
      expect(err.message).not.toContain(CODE);
    }
    expect(w.f).not.toHaveBeenCalled();
  });

  it.each([
    ["no verificationToken", () => json({})],
    ["a token that is not a JWT", () => json({ verificationToken: "nope" })],
    ["a token without a public_key", () => json({ verificationToken: verificationToken({ id: "t" }) })],
  ])("a verify answer with %s is AccountsError invalid_response, and no login is sent", async (_n, res) => {
    const w = world({ verify: () => res() });
    const err = await login(w).catch((e) => e);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err).toMatchObject({ code: "invalid_response" });
    expect(w.sent).toHaveLength(1);
  });

  it("a token bound to another key is AccountsError invalid_response: nothing is signed for it", async () => {
    const other = bytesToHex(p256.getPublicKey(hexToBytes("33".repeat(32)), true));
    const w = world({ verify: () => json({ verificationToken: verificationToken(tokenClaims(other)) }) });
    const err = await login(w).catch((e) => e);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err).toMatchObject({ code: "invalid_response" });
    expect(w.sent).toHaveLength(1);
  });

  it("a token naming the session key in uncompressed form is the same key: the login goes ahead", async () => {
    const key = fixedKey();
    const uncompressed = bytesToHex(p256.getPublicKey(hexToBytes(key.privateKey), false));
    const w = world({ verify: () => json({ verificationToken: verificationToken(tokenClaims(uncompressed)) }) });
    await login(w, { sessionKey: key });
    const body = w.sent[1]!.body;
    expect(body.sessionPublicKey).toBe(key.publicKey);
    expect((body.clientSignature as Record<string, string>).publicKey).toBe(uncompressed);
  });

  it("a login error is AccountsError from its body", async () => {
    const w = world({ login: () => json({ error: { code: "unauthenticated", message: "no" } }, 401) });
    await expect(login(w)).rejects.toMatchObject({ name: "AccountsError", code: "unauthenticated", status: 401 });
  });

  it("wraps a fetch rejection in NetworkError", async () => {
    const boom = new TypeError("fetch failed");
    const w = world();
    const err = await loginWithEmail(
      withFetch(async () => {
        throw boom;
      }),
      { email: "a@b.c", codeId: "c1", code: CODE, encryptionTarget: w.enclave.encryptionTarget }
    ).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.cause).toBe(boom);
  });
});

describe("email login answer: session, emailVerified and otherCredentials (contracts 2 and 3)", () => {
  const answer = (over: Record<string, unknown>) => login(world({ answer: loginAnswer(over) }));

  it("returns both booleans as accounts sent them", async () => {
    const r = await answer({ emailVerified: false, otherCredentials: true });
    expect(r).toMatchObject({ emailVerified: false, otherCredentials: true });
    expectTypeOf(r.emailVerified).toEqualTypeOf<boolean>();
    expectTypeOf(r.otherCredentials).toEqualTypeOf<boolean>();
    expect(await answer({ emailVerified: true, otherCredentials: false })).toMatchObject({
      emailVerified: true,
      otherCredentials: false,
    });
  });

  it.each([
    ["emailVerified missing", { emailVerified: undefined }],
    ["otherCredentials missing", { otherCredentials: undefined }],
    ["emailVerified not a boolean", { emailVerified: "true" }],
    ["otherCredentials not a boolean", { otherCredentials: 0 }],
    ["session missing", { session: undefined }],
    ["session not a string", { session: 1 }],
    ["a credentialBundle instead of a session (an older accounts)", { session: undefined, credentialBundle: "cb" }],
    ["a wallet that is not an address", { walletAddress: "nope" }],
  ])("%s is AccountsError invalid_response (never a reassuring default)", async (_n, over) => {
    const err = await answer(over).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountsError);
    expect(err).toMatchObject({ code: "invalid_response" });
  });
});
