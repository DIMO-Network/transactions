import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { ApiKeyStamper } from "@turnkey/api-key-stamper";
import { TurnkeyClient, TurnkeyRequestError } from "@turnkey/http";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";

import { loginWithEmail } from "../../../src/accounts/account/login.js";
import type { SessionKeyPair } from "../../../src/accounts/account/otp.js";
import {
  attachPhone,
  detachPhone,
  getPhoneCodeStatus,
  loginWithPhone,
  type PhoneCodeProof,
  provePhoneCode,
  requestPhoneCode,
  toUsPhone,
} from "../../../src/accounts/account/phone-code.js";
import type { SdkConfig } from "../../../src/accounts/config.js";
import {
  AccountsError,
  NetworkError,
  NoAccountError,
  NoPhoneAccountError,
  TurnkeyError,
  UsageError,
} from "../../../src/accounts/errors.js";
import { fakeEnclave, jsonLeaves, tokenClaims, verificationToken } from "../fake-otp.js";

// Turnkey's enclave signs encryption targets with a key tests can't use: check them against
// the test enclave's key instead.
vi.mock("@turnkey/crypto", async (importOriginal) =>
  (await import("../fake-otp.js")).withTestEnclaveSigner(await importOriginal())
);

const PHONE = "+12125550123";
const CODE = "493817";
const SESSION = "tk.session.jwt";
const wallet = "0x1111111111111111111111111111111111111111";

const withFetch = (f: unknown): SdkConfig => ({
  accountsUrl: "https://accounts.test/",
  dauthUrl: "https://dauth.test",
  directoryUrl: "https://dir.test",
  turnkeyParentOrgId: "parent",
  rpcUrls: {},
  fetchImpl: f as typeof fetch,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (status: number, code: string, message: string, details: Record<string, unknown> = {}) =>
  json({ error: { code, message, ...details } }, status);

const loginAnswer = (over: Record<string, unknown> = {}) => ({
  subOrganizationId: "sub",
  walletAddress: wallet,
  did: null,
  session: SESSION,
  emailVerified: true,
  otherCredentials: false,
  ...over,
});
const me = (over: Record<string, unknown> = {}) => ({
  did: null,
  email: "a@b.c",
  emailVerified: true,
  subOrganizationId: "sub",
  walletAddress: wallet,
  smartAccount: null,
  hasPasskey: false,
  credentialIds: [],
  hasPhone: true,
  phone: { number: PHONE, verifiedAt: "2026-12-24T10:00:00.000Z" },
  ...over,
});

type Sent = { method: string; path: string; headers: Headers; body: Record<string, unknown> | undefined };

/**
 * accounts plus Turnkey's OTP enclave. The verify routes open the sealed bundle and answer a
 * token bound to the key sealed in it; `routes` overrides any "METHOD /path".
 */
function world(routes: Record<string, (body: Record<string, unknown>) => Response> = {}) {
  const enclave = fakeEnclave();
  const sent: Sent[] = [];
  const opened: { otp_code: string; public_key: string }[] = [];
  const verify = async (body: Record<string, unknown>, claims: Record<string, unknown>) => {
    const o = await enclave.open(body.encryptedOtpBundle as string);
    opened.push(o);
    if (o.otp_code !== CODE) return refusal(401, "unauthenticated", "wrong code");
    return json({ verificationToken: verificationToken(tokenClaims(o.public_key, claims)) });
  };
  const f = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const path = url.replace("https://accounts.test/api/v2", "");
    const body = init.body === undefined ? undefined : (JSON.parse(init.body as string) as Record<string, unknown>);
    sent.push({ method, path, headers: new Headers(init.headers), body });
    const route = routes[`${method} ${path}`];
    if (route) return route(body ?? {});
    switch (`${method} ${path}`) {
      case "GET /phone-codes":
        return json({ signIn: "on", offers: true, country: "US" });
      case "POST /phone-codes":
        return json({ codeId: "p1", encryptionTarget: enclave.encryptionTarget }, 202);
      case "POST /phone-codes/verify":
        return verify(body!, { verification_type: "OTP_TYPE_SMS", contact: PHONE });
      case "POST /email-codes/verify":
        return verify(body!, {});
      case "POST /login/phone":
        return json(loginAnswer({ email: "a@b.c" }));
      case "POST /login/email":
        return json(loginAnswer());
      case "PUT /me/phone":
        return json(me());
      case "DELETE /me/phone":
        return json(me({ hasPhone: false, phone: null }));
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  return { cfg: withFetch(f), f, sent, opened, enclave };
}

const prove = (w: ReturnType<typeof world>, over: { code?: string; sessionKey?: SessionKeyPair } = {}) =>
  provePhoneCode(w.cfg, {
    phone: PHONE,
    codeId: "p1",
    code: over.code ?? CODE,
    encryptionTarget: w.enclave.encryptionTarget,
    ...(over.sessionKey ? { sessionKey: over.sessionKey } : {}),
  });

const fixedKey = (): SessionKeyPair => {
  const privateKey = "5a".repeat(32);
  return { privateKey, publicKey: bytesToHex(p256.getPublicKey(hexToBytes(privateKey), true)) };
};

/** A real Turnkey client stamping with `key`; only whoami, its one request, is answered here. */
function turnkey(key: SessionKeyPair) {
  const client = new TurnkeyClient(
    { baseUrl: "https://api.turnkey.com" },
    new ApiKeyStamper({ apiPublicKey: key.publicKey, apiPrivateKey: key.privateKey })
  );
  const getWhoami = vi.fn(async () => ({
    organizationId: "sub",
    organizationName: "DIMO a@b.c",
    userId: "end-user",
    username: "a@b.c",
  }));
  client.getWhoami = getWhoami;
  return { client, getWhoami };
}

type Stamped = { url: string; body: string; stamp: { stampHeaderName: string; stampHeaderValue: string } };

/** What accounts checks before it forwards a stamped request; returns the activity. */
function readStamped(value: unknown, key: SessionKeyPair): Record<string, unknown> {
  const signed = value as Stamped;
  expect(Object.keys(signed).sort()).toEqual(["body", "stamp", "url"]);
  expect(signed.url).toBe("https://api.turnkey.com/public/v1/submit/update_user_phone_number");
  expect(signed.stamp.stampHeaderName).toBe("X-Stamp");
  const stamp = JSON.parse(new TextDecoder().decode(base64urlnopad.decode(signed.stamp.stampHeaderValue))) as {
    publicKey: string;
    signature: string;
  };
  expect(stamp.publicKey).toBe(key.publicKey);
  expect(
    p256.verify(hexToBytes(stamp.signature), utf8ToBytes(signed.body), hexToBytes(key.publicKey), {
      format: "der",
      lowS: false,
    })
  ).toBe(true);
  const activity = JSON.parse(signed.body) as Record<string, unknown>;
  expect(JSON.stringify(activity)).toBe(signed.body);
  expect(Object.keys(activity).sort()).toEqual(["organizationId", "parameters", "timestampMs", "type"]);
  expect(Math.abs(Number(activity.timestampMs) - Date.now())).toBeLessThan(60_000);
  expect(activity.timestampMs).toMatch(/^\d+$/);
  return activity;
}

/** Everything of an error that a log or an error reporter could pick up, causes included. */
const surfaces = (e: unknown): string =>
  [
    String(e),
    (e as Error).stack,
    JSON.stringify(e),
    inspect(e, { depth: 10, showHidden: true }),
    ...Object.getOwnPropertyNames(e as object).map((k) => inspect((e as Record<string, unknown>)[k], { depth: 10 })),
  ].join("\n");

describe("toUsPhone", () => {
  it.each(["(212) 555-0123", "1 212 555 0123", "+1 212-555-0123", "2125550123"])("%s", (t) =>
    expect(toUsPhone(t)).toBe("+12125550123")
  );

  it("finds the + behind the invisible marks a number copied from Contacts carries", () => {
    expect(toUsPhone("\u202a+1 (212) 555-0123\u202c")).toBe(PHONE);
  });

  it.each(["２１２５５５０１２３", "（２１２）５５５－０１２３", "＋１ ２１２ ５５５ ０１２３"])(
    "reads the full-width digits and signs a Japanese or Chinese keyboard types: %s",
    (t) => expect(toUsPhone(t)).toBe(PHONE)
  );

  it("keeps another country's number as it is: a leading + says which country, whatever the length", () => {
    expect(toUsPhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(toUsPhone("+212 555 0123")).toBe("+2125550123");
  });

  it("leaves a number that isn't complete alone", () => {
    expect(toUsPhone("(212) 555")).toBe("212555");
    expect(toUsPhone("")).toBe("");
  });
});

describe("getPhoneCodeStatus", () => {
  it("GETs /api/v2/phone-codes", async () => {
    const w = world();
    expect(await getPhoneCodeStatus(w.cfg)).toEqual({ signIn: "on", offers: true, country: "US" });
    expect(w.sent).toMatchObject([{ method: "GET", path: "/phone-codes" }]);
    const off = world({ "GET /phone-codes": () => json({ signIn: "off", offers: false, country: null }) });
    expect(await getPhoneCodeStatus(off.cfg)).toEqual({ signIn: "off", offers: false, country: null });
  });

  it.each([
    ["an unknown signIn", { signIn: "maybe", offers: true, country: "US" }],
    ["no offers", { signIn: "on", country: "US" }],
    ["no country", { signIn: "on", offers: true }],
  ])("an answer with %s is invalid_response", async (_n, body) => {
    const w = world({ "GET /phone-codes": () => json(body) });
    await expect(getPhoneCodeStatus(w.cfg)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("an accounts without the route is an AccountsError, for the app to read as off", async () => {
    const w = world({ "GET /phone-codes": () => new Response("<html>", { status: 404 }) });
    await expect(getPhoneCodeStatus(w.cfg)).rejects.toMatchObject({ code: "unknown_error", status: 404 });
  });
});

describe("requestPhoneCode", () => {
  it("POSTs { phone } to /api/v2/phone-codes, with no session when none is given", async () => {
    const w = world();
    expect(await requestPhoneCode(w.cfg, { phone: PHONE })).toEqual({
      codeId: "p1",
      encryptionTarget: w.enclave.encryptionTarget,
    });
    expect(w.sent).toMatchObject([{ method: "POST", path: "/phone-codes", body: { phone: PHONE } }]);
    expect(w.sent[0]!.body).toEqual({ phone: PHONE });
    expect(w.sent[0]!.headers.get("authorization")).toBeNull();
  });

  it("sends the session as Bearer when signed in", async () => {
    const w = world();
    await requestPhoneCode(w.cfg, { phone: PHONE, session: SESSION });
    expect(w.sent[0]!.headers.get("authorization")).toBe(`Bearer ${SESSION}`);
    expect(w.sent[0]!.body).toEqual({ phone: PHONE });
  });

  it("refuses an empty session rather than ask as someone signed out", async () => {
    const w = world();
    await expect(requestPhoneCode(w.cfg, { phone: PHONE, session: "" })).rejects.toBeInstanceOf(UsageError);
    expect(w.f).not.toHaveBeenCalled();
  });

  it.each([
    [400, "phone_unsupported"],
    [400, "phone_refused"],
    [429, "rate_limited"],
    [503, "phone_off"],
  ])("%i %s is an AccountsError with that code", async (status, code) => {
    const w = world({ "POST /phone-codes": () => refusal(status, code, "no") });
    const e = await requestPhoneCode(w.cfg, { phone: PHONE }).catch((x) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ code, status });
  });

  it("an answer without encryptionTarget is invalid_response", async () => {
    const w = world({ "POST /phone-codes": () => json({ codeId: "p1" }, 202) });
    await expect(requestPhoneCode(w.cfg, { phone: PHONE })).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("provePhoneCode", () => {
  it("seals the code with the session key and trades only the bundle at /api/v2/phone-codes/verify", async () => {
    const w = world();
    const proof = await prove(w);
    expect(w.sent.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /phone-codes/verify"]);
    const body = w.sent[0]!.body!;
    expect(Object.keys(body).sort()).toEqual(["codeId", "encryptedOtpBundle", "phone"]);
    expect(body).toMatchObject({ phone: PHONE, codeId: "p1" });
    expect(jsonLeaves(body).strings).not.toContain(CODE);
    expect(w.opened).toEqual([{ otp_code: CODE, public_key: proof.sessionKey.publicKey }]);
  });

  it("answers everything the later calls need, signed with the session key", async () => {
    const key = fixedKey();
    const proof = await prove(world(), { sessionKey: key });
    expect(Object.keys(proof).sort()).toEqual([
      "clientSignature",
      "codeId",
      "phone",
      "sessionKey",
      "verificationToken",
    ]);
    expect(proof).toMatchObject({ phone: PHONE, codeId: "p1", sessionKey: key });
    const { message, signature, publicKey } = proof.clientSignature;
    expect(publicKey).toBe(key.publicKey);
    expect(p256.verify(hexToBytes(signature), utf8ToBytes(message), hexToBytes(publicKey), { lowS: false })).toBe(true);
  });

  it("makes a fresh key by default", async () => {
    const [a, b] = [await prove(world()), await prove(world())];
    expect(a.sessionKey.privateKey).not.toBe(b.sessionKey.privateKey);
  });

  it("a wrong code is accounts' error", async () => {
    const e = await prove(world(), { code: "000000" }).catch((x) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ code: "unauthenticated", status: 401 });
  });

  it("an encryption target Turnkey didn't sign is refused, and nothing is sent", async () => {
    const w = world();
    const encryptionTarget = fakeEnclave(hexToBytes("b2".repeat(32))).encryptionTarget;
    const e = await provePhoneCode(w.cfg, { phone: PHONE, codeId: "p1", code: CODE, encryptionTarget }).catch((x) => x);
    expect(e).toBeInstanceOf(TurnkeyError);
    expect(e).toMatchObject({ code: "encryption_target_invalid" });
    expect(w.f).not.toHaveBeenCalled();
  });

  it("a token bound to another key is invalid_response", async () => {
    const other = bytesToHex(p256.getPublicKey(hexToBytes("33".repeat(32)), true));
    const w = world({
      "POST /phone-codes/verify": () => json({ verificationToken: verificationToken(tokenClaims(other)) }),
    });
    await expect(prove(w)).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("loginWithPhone", () => {
  it("signs in with the key the code was sealed with", async () => {
    const w = world();
    const proof = await prove(w);
    const r = await loginWithPhone(w.cfg, { proof });
    const login = w.sent[1]!;
    expect(`${login.method} ${login.path}`).toBe("POST /login/phone");
    expect(login.body).toEqual({
      phone: PHONE,
      codeId: "p1",
      verificationToken: proof.verificationToken,
      sessionPublicKey: proof.sessionKey.publicKey,
      clientSignature: proof.clientSignature,
    });
    expect(r).toEqual({ ...loginAnswer(), email: "a@b.c", sessionKey: proof.sessionKey });
  });

  it("sends the device key when given", async () => {
    const w = world();
    await loginWithPhone(w.cfg, { proof: await prove(w), deviceKey: "k".repeat(22) });
    expect(w.sent[1]!.body).toMatchObject({ deviceKey: "k".repeat(22) });
  });

  it("throws NoPhoneAccountError on 404, without the proof on it", async () => {
    const w = world({ "POST /login/phone": () => refusal(404, "not_found", "no account for this number") });
    const proof = await prove(w);
    const e = await loginWithPhone(w.cfg, { proof }).catch((x) => x);
    expect(e).toBeInstanceOf(NoPhoneAccountError);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).not.toBeInstanceOf(NoAccountError);
    expect(e).toMatchObject({ name: "NoPhoneAccountError", code: "not_found", status: 404 });
    expect(e.message).toBe("not_found: no account for this number");
    expect(e).not.toHaveProperty("proof");
    const out = surfaces(e);
    for (const secret of [proof.verificationToken, proof.sessionKey.privateKey, proof.clientSignature.signature])
      expect(out).not.toContain(secret);
  });

  it("a 404 that isn't accounts' own (a missing route) is not 'no account'", async () => {
    const w = world({ "POST /login/phone": () => new Response("<html>", { status: 404 }) });
    const e = await loginWithPhone(w.cfg, { proof: await prove(w) }).catch((x) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).not.toBeInstanceOf(NoPhoneAccountError);
  });

  it("a proof that doesn't check out, an expired one included, is accounts' 401", async () => {
    const w = world({ "POST /login/phone": () => refusal(401, "unauthenticated", "invalid or expired code") });
    await expect(loginWithPhone(w.cfg, { proof: await prove(w) })).rejects.toMatchObject({
      code: "unauthenticated",
      status: 401,
    });
  });

  it("an answer without the email is invalid_response", async () => {
    const w = world({ "POST /login/phone": () => json(loginAnswer()) });
    await expect(loginWithPhone(w.cfg, { proof: await prove(w) })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("the same key then signs in by email", async () => {
    const w = world({ "POST /login/phone": () => refusal(404, "not_found", "no account for this number") });
    const proof = await prove(w);
    await expect(loginWithPhone(w.cfg, { proof })).rejects.toBeInstanceOf(NoPhoneAccountError);
    const r = await loginWithEmail(w.cfg, {
      email: "a@b.c",
      codeId: "c1",
      code: CODE,
      encryptionTarget: w.enclave.encryptionTarget,
      sessionKey: proof.sessionKey,
    });
    expect(r.sessionKey).toEqual(proof.sessionKey);
    expect(w.opened.map((o) => o.public_key)).toEqual([proof.sessionKey.publicKey, proof.sessionKey.publicKey]);
    expect(w.sent.at(-1)).toMatchObject({
      path: "/login/email",
      body: { sessionPublicKey: proof.sessionKey.publicKey },
    });
  });
});

describe("attachPhone", () => {
  const attach = async (
    w: ReturnType<typeof world>,
    over: { session?: string; replace?: boolean; move?: boolean } = {}
  ) => {
    const proof = await prove(w);
    const tk = turnkey(proof.sessionKey);
    const done = attachPhone(w.cfg, tk.client, { session: SESSION, subOrganizationId: "sub", proof, ...over });
    return { proof, tk, done };
  };

  it("stamps UPDATE_USER_PHONE_NUMBER with the number and the token", async () => {
    const w = world();
    const { proof, tk, done } = await attach(w);
    expect(await done).toEqual(me());
    expect(tk.getWhoami).toHaveBeenCalledWith({ organizationId: "sub" });
    const put = w.sent.at(-1)!;
    expect(`${put.method} ${put.path}`).toBe("PUT /me/phone");
    expect(put.headers.get("authorization")).toBe(`Bearer ${SESSION}`);
    const { signedPhoneUpdate, ...rest } = put.body!;
    expect(rest).toEqual({ codeId: "p1", verificationToken: proof.verificationToken });
    expect(readStamped(signedPhoneUpdate, proof.sessionKey)).toMatchObject({
      type: "ACTIVITY_TYPE_UPDATE_USER_PHONE_NUMBER",
      organizationId: "sub",
      parameters: { userId: "end-user", userPhoneNumber: PHONE, verificationToken: proof.verificationToken },
    });
    const { parameters } = JSON.parse((signedPhoneUpdate as Stamped).body) as { parameters: object };
    expect(Object.keys(parameters).sort()).toEqual(["userId", "userPhoneNumber", "verificationToken"]);
  });

  it("sends replace and move only once the person said yes", async () => {
    const w = world();
    await (
      await attach(w, { replace: true, move: true })
    ).done;
    expect(w.sent.at(-1)!.body).toMatchObject({ replace: true, move: true });
    await (
      await attach(w, { replace: false, move: false })
    ).done;
    expect(Object.keys(w.sent.at(-1)!.body!).sort()).toEqual(["codeId", "signedPhoneUpdate", "verificationToken"]);
  });

  it("carries last2 from has_other_phone", async () => {
    const w = world({ "PUT /me/phone": () => refusal(409, "has_other_phone", "another number", { last2: "42" }) });
    await expect((await attach(w)).done).rejects.toMatchObject({
      code: "has_other_phone",
      status: 409,
      details: { last2: "42" },
    });
  });

  it.each([
    [409, "on_another_account"],
    [409, "moved_recently"],
    [409, "cannot_hold_phone"],
    [410, "phone_code_expired"],
    [401, "unauthenticated"],
  ])("%i %s is an AccountsError with that code", async (status, code) => {
    const w = world({ "PUT /me/phone": () => refusal(status, code, "no") });
    const e = await (await attach(w)).done.catch((x) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ code, status });
    expect(e.details).toBeUndefined();
  });

  it("refuses an empty session before Turnkey is asked anything", async () => {
    const w = world();
    const { tk, done } = await attach(w, { session: "" });
    await expect(done).rejects.toMatchObject({ code: "session_required" });
    expect(tk.getWhoami).not.toHaveBeenCalled();
    expect(w.sent).toHaveLength(1); // the proof's
  });

  it("a Turnkey failure propagates as it is, and accounts is not asked", async () => {
    const w = world();
    const proof = await prove(w);
    const { client, getWhoami } = turnkey(proof.sessionKey);
    const expired = new TurnkeyRequestError({ code: 16, message: "expired api key", details: null });
    getWhoami.mockRejectedValue(expired);
    const e = await attachPhone(w.cfg, client, { session: SESSION, subOrganizationId: "sub", proof }).catch((x) => x);
    expect(e).toBe(expired);
    expect(w.sent).toHaveLength(1); // the proof's
  });
});

describe("detachPhone", () => {
  it("stamps UPDATE_USER_PHONE_NUMBER with an empty number and no token", async () => {
    const w = world();
    const key = fixedKey();
    const { client, getWhoami } = turnkey(key);
    const r = await detachPhone(w.cfg, client, { session: SESSION, subOrganizationId: "sub" });
    expect(r).toMatchObject({ hasPhone: false, phone: null });
    expect(getWhoami).toHaveBeenCalledWith({ organizationId: "sub" });
    const del = w.sent.at(-1)!;
    expect(`${del.method} ${del.path}`).toBe("DELETE /me/phone");
    expect(del.headers.get("authorization")).toBe(`Bearer ${SESSION}`);
    expect(Object.keys(del.body!)).toEqual(["signedPhoneRemoval"]);
    const activity = readStamped(del.body!.signedPhoneRemoval, key);
    expect(activity).toMatchObject({ type: "ACTIVITY_TYPE_UPDATE_USER_PHONE_NUMBER", organizationId: "sub" });
    expect(activity.parameters).toEqual({ userId: "end-user", userPhoneNumber: "" });
  });

  it("an accounts refusal is an AccountsError with its code", async () => {
    const w = world({ "DELETE /me/phone": () => refusal(401, "unauthenticated", "session expired") });
    const { client } = turnkey(fixedKey());
    const e = await detachPhone(w.cfg, client, { session: SESSION, subOrganizationId: "sub" }).catch((x) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ code: "unauthenticated", status: 401, message: "unauthenticated: session expired" });
  });

  it("refuses an empty session before Turnkey is asked anything", async () => {
    const w = world();
    const { client, getWhoami } = turnkey(fixedKey());
    const e = await detachPhone(w.cfg, client, { session: "", subOrganizationId: "sub" }).catch((x) => x);
    expect(e).toBeInstanceOf(UsageError);
    expect(e).toMatchObject({ code: "session_required" });
    expect(getWhoami).not.toHaveBeenCalled();
    expect(w.f).not.toHaveBeenCalled();
  });
});

describe("no error message contains the number", () => {
  // Every answer repeats what was sent, as a careless service or a proxy in front of it could.
  const echo = (body: Record<string, unknown>) =>
    refusal(400, "bad_request", `refused: ${JSON.stringify(body)} for ${PHONE.slice(1)}`, {
      received: body,
      list: [PHONE],
      last2: "23",
    });

  const leaks = async (e: unknown, proof?: PhoneCodeProof) => {
    expect(e).toBeInstanceOf(Error);
    const out = surfaces(e);
    expect(out).not.toMatch(/212\D{0,4}555\D{0,4}0123/);
    for (const secret of [CODE, SESSION, ...(proof ? [proof.verificationToken] : [])])
      expect(out).not.toContain(secret);
  };

  /** Every phone call that reads accounts' answer, against a server that always gives `answer`. */
  const everyCall = async (answer: () => Response) => {
    const proof = await prove(world());
    const { client } = turnkey(proof.sessionKey);
    const cfg = withFetch(async () => answer());
    const signedIn = { session: SESSION, subOrganizationId: "sub" };
    const { encryptionTarget } = fakeEnclave();
    const calls: Record<string, () => Promise<unknown>> = {
      getPhoneCodeStatus: () => getPhoneCodeStatus(cfg),
      requestPhoneCode: () => requestPhoneCode(cfg, { phone: PHONE, session: SESSION }),
      provePhoneCode: () => provePhoneCode(cfg, { phone: PHONE, codeId: "p1", code: CODE, encryptionTarget }),
      loginWithPhone: () => loginWithPhone(cfg, { proof }),
      attachPhone: () => attachPhone(cfg, client, { ...signedIn, proof }),
      detachPhone: () => detachPhone(cfg, client, signedIn),
    };
    const errors: [string, AccountsError][] = [];
    for (const [name, run] of Object.entries(calls))
      errors.push([name, (await run().catch((x) => x)) as AccountsError]);
    return errors;
  };

  it.each([
    "+12125550123",
    "2125550123",
    "(212) 555-0123",
    "212-555-0123",
    "212.555.0123",
    "1 212 555 0123",
    "+1 (212) 555-0123",
    "tel:+1-212-555-0123",
    "+1\u00a0212\u2011555\u20110123",
  ])("nor a number accounts writes as %s, in any call", async (number) => {
    const answer = () =>
      refusal(409, "has_other_phone", `${number}, not ${number}.`, {
        last2: "42",
        numbers: [number, { number, digits: 2125550123, [number]: true }],
      });
    for (const [name, e] of await everyCall(answer)) {
      expect(e, name).toBeInstanceOf(AccountsError);
      await leaks(e);
      expect(e.details, name).toMatchObject({ last2: "42" });
      expect(e.message, name).toMatch(/^has_other_phone: .*\[removed\], not .*\[removed\]\.$/);
    }
  });

  it("nor the session it sent", async () => {
    const answer = () => refusal(401, "unauthenticated", `bad session ${SESSION}`, { header: `Bearer ${SESSION}` });
    const errors = new Map(await everyCall(answer));
    for (const name of ["requestPhoneCode", "attachPhone", "detachPhone"]) await leaks(errors.get(name));
  });

  it("and leaves other digits alone: dates, times, ids, last2", async () => {
    const details = {
      last2: "42",
      at: "2026-12-24T10:00:00.000Z",
      ms: 1766570400000,
      s: 1766570400,
      id: "3f1c2b9e-7d4a-4e8b-9c1d-5a6b7c8d9e0f",
    };
    for (const [name, e] of await everyCall(() => refusal(429, "rate_limited", "3 tries, wait 3600 s", details))) {
      expect(e.message, name).toBe("rate_limited: 3 tries, wait 3600 s");
      expect(e.details, name).toEqual(details);
    }
  });

  it("nor the code or the token, in any field, whatever accounts answers", async () => {
    const w = world({
      "POST /phone-codes": echo,
      "POST /login/phone": echo,
      "PUT /me/phone": echo,
    });
    const proof = await prove(w);
    const { client } = turnkey(proof.sessionKey);
    const login = await loginWithPhone(w.cfg, { proof }).catch((x) => x);
    await leaks(login, proof);
    expect(login).toMatchObject({ code: "bad_request", status: 400, details: { last2: "23" } });
    await leaks(await requestPhoneCode(w.cfg, { phone: PHONE }).catch((x) => x));
    const typed = await requestPhoneCode(w.cfg, { phone: "(212) 555-0123" }).catch((x) => x);
    await leaks(typed);
    expect(surfaces(typed)).not.toContain("555-0123");
    await leaks(
      await attachPhone(w.cfg, client, { session: SESSION, subOrganizationId: "sub", proof }).catch((x) => x),
      proof
    );

    const v = world({ "POST /phone-codes/verify": (b) => echo({ ...b, typed: CODE }) });
    await leaks(await prove(v).catch((x) => x));
  });

  it("nor NoPhoneAccountError, nor a request that never got an answer", async () => {
    const w = world({ "POST /login/phone": () => refusal(404, "not_found", `no account for ${PHONE}`) });
    const proof = await prove(w);
    const e = await loginWithPhone(w.cfg, { proof }).catch((x) => x);
    expect(e).toBeInstanceOf(NoPhoneAccountError);
    await leaks(e, proof);
    const offline = withFetch(async () => {
      throw new TypeError("Network request failed");
    });
    const n = await loginWithPhone(offline, { proof }).catch((x) => x);
    expect(n).toBeInstanceOf(NetworkError);
    await leaks(n, proof);
  });
});
