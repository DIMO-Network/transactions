import { p256 } from "@noble/curves/nist.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { ApiKeyStamper, SignatureFormat } from "@turnkey/api-key-stamper";
import { getClientSignatureMessageForLogin } from "@turnkey/core";
import { describe, expect, it } from "vitest";

import { buildLoginSignatureMessage, sessionKeyPair, signRawP256 } from "../../../src/accounts/account/otp.js";
import { UsageError } from "../../../src/accounts/errors.js";
import { TOKEN_ID, tokenClaims, verificationToken } from "../fake-otp.js";

const SESSION_PUB = "02" + "5c".repeat(32);
const core = (verificationToken: string, sessionPublicKey?: string) =>
  getClientSignatureMessageForLogin({
    verificationToken,
    ...(sessionPublicKey !== undefined ? { sessionPublicKey } : {}),
  }).message;

// A token whose payload's base64url has no "-" or "_": @turnkey/core decodes it with atob.
const FIXTURE = verificationToken(tokenClaims(SESSION_PUB, { exp: "1764806400000" }));

describe("buildLoginSignatureMessage", () => {
  it("is byte for byte @turnkey/core's getClientSignatureMessageForLogin(...).message", () => {
    expect(FIXTURE.split(".")[1]).not.toMatch(/[-_]/);
    const other = "03" + "a7".repeat(32);
    for (const spk of [SESSION_PUB, other]) {
      expect(buildLoginSignatureMessage(FIXTURE, spk)).toBe(core(FIXTURE, spk));
    }
  });

  it("pins the exact message", () => {
    expect(buildLoginSignatureMessage(FIXTURE, SESSION_PUB)).toBe(
      `{"login":{"publicKey":"${SESSION_PUB}"},"tokenId":"${TOKEN_ID}","type":"USAGE_TYPE_LOGIN"}`
    );
  });

  it("falls back to the token's key for an empty sessionPublicKey, as core does", () => {
    const token = verificationToken(tokenClaims("03" + "11".repeat(32)));
    expect(buildLoginSignatureMessage(token, "")).toBe(core(token, ""));
    expect(buildLoginSignatureMessage(token, "")).toContain(`"publicKey":"03${"11".repeat(32)}"`);
  });

  it("matches core across claim orders and extra claims", () => {
    const claims = { public_key: SESSION_PUB, extra: { a: [1, 2] }, id: "tok-1", contact: "x@y.z" };
    const token = verificationToken(claims);
    expect(buildLoginSignatureMessage(token, SESSION_PUB)).toBe(core(token, SESSION_PUB));
  });

  it("decodes a payload with base64url's - and _ (core's atob would throw on it)", () => {
    // "?>" in the contact puts 0x3e/0x3f at a third-byte position, which encodes to - or _.
    let token = "";
    for (const pad of ["", "a", "aa"]) {
      token = verificationToken(tokenClaims(SESSION_PUB, { contact: `${pad}???>>>~~~@x.y` }));
      if (/[-_]/.test(token.split(".")[1]!)) break;
    }
    expect(token.split(".")[1]).toMatch(/[-_]/);
    expect(buildLoginSignatureMessage(token, SESSION_PUB)).toBe(
      `{"login":{"publicKey":"${SESSION_PUB}"},"tokenId":"${TOKEN_ID}","type":"USAGE_TYPE_LOGIN"}`
    );
  });

  const payload = (o: unknown) =>
    `e30.${typeof o === "string" ? o : base64urlnopad.encode(utf8ToBytes(JSON.stringify(o)))}.sig`;
  it.each([
    ["not a JWT", "nope"],
    ["a payload that is not base64url", "e30.!!!.sig"],
    // Proper base64url, as the login decodes it: standard base64's + and / are not in it.
    [
      "a payload in standard base64 (+ or /)",
      `e30.${base64urlnopad
        .encode(utf8ToBytes(JSON.stringify({ id: "t", public_key: SESSION_PUB, c: "???>>>~~~" })))
        .replace(/-/g, "+")
        .replace(/_/g, "/")}.sig`,
    ],
    ["a payload that is not JSON", payload(base64urlnopad.encode(utf8ToBytes("not json")))],
    ["a payload that is not an object", payload([1])],
    ["no public_key", payload({ id: "t" })],
    ["no id", payload({ public_key: SESSION_PUB })],
    ["a non-string id", payload({ id: 7, public_key: SESSION_PUB })],
  ])("refuses %s with UsageError token_invalid", (_n, token) => {
    const err = (() => {
      try {
        return buildLoginSignatureMessage(token, SESSION_PUB);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(UsageError);
    expect(err).toMatchObject({ code: "token_invalid" });
  });
});

// @turnkey/api-key-stamper's sign(message, SignatureFormat.Raw): SHA-256 of the UTF-8
// message, P-256 ECDSA, the DER signature converted to r||s (32 bytes each), lowercase hex.
// Its pure-JS runtime signs with noble's RFC 6979 and no low-S normalisation, so the same
// key and message give the same bytes.
describe("signRawP256", () => {
  const keys = ["01".repeat(32), "7f".repeat(32), bytesToHex(p256.utils.randomSecretKey())];
  const messages = [
    buildLoginSignatureMessage(FIXTURE, SESSION_PUB),
    "",
    "hello",
    'unicode: "żółć" ✓ 🚗',
    "x".repeat(1000),
  ];
  const stamper = (priv: string, runtimeOverride: "purejs" | "node") =>
    new ApiKeyStamper({
      apiPrivateKey: priv,
      apiPublicKey: bytesToHex(p256.getPublicKey(hexToBytes(priv), true)),
      runtimeOverride,
    });

  it("equals ApiKeyStamper.sign(message, SignatureFormat.Raw) byte for byte (pure-JS runtime)", async () => {
    let highS = 0;
    for (const priv of keys) {
      for (const m of messages) {
        const ours = signRawP256(m, priv);
        expect(ours).toBe(await stamper(priv, "purejs").sign(m, SignatureFormat.Raw));
        if (p256.Signature.fromBytes(hexToBytes(ours), "compact").hasHighS()) highS++;
      }
    }
    // Not normalised to low S, as Turnkey's stamper does not.
    expect(highS).toBeGreaterThan(0);
  });

  it("is 64 bytes r||s in lowercase hex", () => {
    expect(signRawP256("m", keys[0]!)).toMatch(/^[0-9a-f]{128}$/);
  });

  it("verifies the way the Node-runtime stamper's signatures do: WebCrypto ECDSA SHA-256 over the UTF-8 message", async () => {
    for (const priv of keys) {
      const pub = p256.getPublicKey(hexToBytes(priv), false);
      const key = await crypto.subtle.importKey("raw", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      for (const m of messages) {
        const theirs = await stamper(priv, "node").sign(m, SignatureFormat.Raw);
        for (const sig of [signRawP256(m, priv), theirs]) {
          expect(sig).toMatch(/^[0-9a-f]{128}$/);
          const ok = await crypto.subtle.verify(
            { name: "ECDSA", hash: "SHA-256" },
            key,
            hexToBytes(sig),
            utf8ToBytes(m)
          );
          expect(ok).toBe(true);
        }
      }
    }
  });
});

describe("sessionKeyPair", () => {
  it("makes a fresh P-256 pair in Turnkey's API-key form (hex private key, compressed hex public key)", async () => {
    const a = sessionKeyPair();
    const b = sessionKeyPair();
    expect(a.privateKey).toMatch(/^[0-9a-f]{64}$/);
    expect(a.publicKey).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(a.privateKey).not.toBe(b.privateKey);
    expect(a.publicKey).toBe(bytesToHex(p256.getPublicKey(hexToBytes(a.privateKey), true)));
    // ApiKeyStamper's pure-JS runtime refuses a public key that is not the private key's.
    await expect(
      new ApiKeyStamper({ apiPublicKey: a.publicKey, apiPrivateKey: a.privateKey, runtimeOverride: "purejs" }).stamp(
        "x"
      )
    ).resolves.toBeDefined();
  });

  it("returns a given pair, lowercased", () => {
    const priv = "AB".repeat(32);
    const pub = bytesToHex(p256.getPublicKey(hexToBytes(priv), true));
    expect(sessionKeyPair({ privateKey: priv, publicKey: pub.toUpperCase() })).toEqual({
      privateKey: priv.toLowerCase(),
      publicKey: pub,
    });
  });

  it.each([
    [
      "another key's public key",
      { privateKey: "01".repeat(32), publicKey: bytesToHex(p256.getPublicKey(hexToBytes("02".repeat(32)), true)) },
    ],
    [
      "an uncompressed public key",
      { privateKey: "01".repeat(32), publicKey: bytesToHex(p256.getPublicKey(hexToBytes("01".repeat(32)), false)) },
    ],
    ["a short private key", { privateKey: "01".repeat(31), publicKey: "02" + "00".repeat(32) }],
    ["a zero private key", { privateKey: "00".repeat(32), publicKey: "02" + "00".repeat(32) }],
    ["a private key that is not hex", { privateKey: "zz".repeat(32), publicKey: "02" + "00".repeat(32) }],
  ])("refuses %s with UsageError key_pair_invalid, without naming the private key", (_n, pair) => {
    let err: unknown;
    try {
      sessionKeyPair(pair);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UsageError);
    expect(err).toMatchObject({ code: "key_pair_invalid" });
    expect((err as Error).message).not.toContain(pair.privateKey);
  });
});
