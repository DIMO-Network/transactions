import { describe, expect, it } from "vitest";

import {
  APP_SERVICE_ID,
  APP_SERVICE_TYPE,
  appProfile,
  assertAppDid,
  assertCarDid,
  assertOrgDid,
  assertPersonDid,
  buildAppGenesis,
  InvalidAppProfileError,
  MAX_REDIRECT_URIS,
  PolicyError,
  type PolicyErrorCode,
  REDIRECT_SERVICE_TYPE,
  type UnsignedOperation,
  validateAppName,
  validateRedirectUri,
} from "../../../src/accounts/core/index.js";
import type { DidDocument } from "../../../src/accounts/directory/client.js";
import vectors from "../fixtures/did-ops.json";

type Case = { name: string; unsigned: UnsignedOperation };
const byName = (n: string) => (vectors.cases as unknown as Case[]).find((c) => c.name === n)!.unsigned;
const WALLET = byName("genesis-wallet-only").rotationKeys[0]!;
const R1 = byName("genesis-wallet-r1-signing").verificationMethods.signing!;
const CAR = byName("car-genesis-k1-custody");
const ORG = byName("org-genesis");

type Svc = { type: string; endpoint: string };
const app = (name = "Fleet Example"): Svc => ({ type: APP_SERVICE_TYPE, endpoint: name });
const redirect = (uri: string): Svc => ({ type: REDIRECT_SERVICE_TYPE, endpoint: uri });

/** An app DID operation with exactly these services. */
const appOp = (services: Record<string, Svc>, over: Partial<UnsignedOperation> = {}): UnsignedOperation => ({
  type: "plc_operation",
  rotationKeys: [WALLET],
  verificationMethods: { signing: R1 },
  alsoKnownAs: [],
  services,
  prev: null,
  ...over,
});

/** The document did-directory resolves for `op` (internal/did/document.go): services sorted by id, id "#" + key. */
const toDocument = (did: string, op: UnsignedOperation) => ({
  "@context": ["https://www.w3.org/ns/did/v1"],
  id: did,
  alsoKnownAs: op.alsoKnownAs,
  verificationMethod: [],
  service: Object.keys(op.services)
    .sort()
    .map((id) => ({ id: `#${id}`, type: op.services[id]!.type, serviceEndpoint: op.services[id]!.endpoint })),
});

const policyCode = (fn: () => unknown): PolicyErrorCode | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return (e as PolicyError).code;
  }
  return undefined;
};

describe("constants", () => {
  it("are the §1 ids, types and limit", () => {
    expect(APP_SERVICE_ID).toBe("dimo_app");
    expect(APP_SERVICE_TYPE).toBe("DimoApp");
    expect(REDIRECT_SERVICE_TYPE).toBe("DimoRedirectUri");
    expect(MAX_REDIRECT_URIS).toBe(10);
  });
});

describe("validateAppName", () => {
  const ok: Record<string, string> = {
    plain: "Fleet Example",
    "one character": "A",
    "64 code points": "a".repeat(64),
    "64 multibyte code points": "é".repeat(64),
    "64 astral code points (128 UTF-16 units)": "🚗".repeat(64),
    "non-latin": "Флот 車",
    "inner whitespace": "a  b",
    "inner no-break space (Zs)": "Fleet Example",
    "inner ideographic space (Zs)": "Fleet　Example",
    emoji: "Road 🚗",
  };
  for (const [label, v] of Object.entries(ok)) {
    it(`accepts ${label}`, () => expect(validateAppName(v)).toBeNull());
  }

  const bad: Record<string, string> = {
    empty: "",
    "65 code points": "a".repeat(65),
    "65 astral code points": "🚗".repeat(65),
    "leading space": " Fleet",
    "trailing space": "Fleet ",
    "trailing newline": "Fleet\n",
    "trailing no-break space": "Fleet ",
    "leading ideographic space": "　Fleet",
    "trailing NEL (Cc, White_Space)": "Fleet\u0085",
    "a lone surrogate (not valid UTF-8)": "Fleet\ud800",
    "a lone low surrogate": "\udc00Fleet",
    "bidi override RLO (Cf)": "Fleet‮Example",
    "bidi isolate LRI (Cf)": "Fleet⁦Example",
    "left-to-right mark (Cf)": "Fleet‎Example",
    "zero-width space (Cf)": "Fleet​Example",
    "zero-width joiner (Cf)": "Fleet‍Example",
    "byte order mark (Cf)": "﻿Fleet",
    "soft hyphen (Cf)": "Fleet­Example",
    "Arabic number sign (Cf)": "Fleet؀",
    "Mongolian vowel separator (Cf)": "Fleet᠎Example",
    "language tag, astral (Cf)": "Fleet\u{e0001}Example",
    "NUL (Cc)": "Fleet\u0000",
    "tab inside (Cc)": "Fleet\tExample",
    "DEL (Cc)": "Fleet\u007fExample",
    "C1 control (Cc)": "Fleet\u0090Example",
    "line separator (Zl)": "Fleet Example",
    "paragraph separator (Zp)": "Fleet Example",
  };
  for (const [label, v] of Object.entries(bad)) {
    it(`refuses ${label}`, () => expect(validateAppName(v)).toEqual(expect.any(String)));
  }

  it("refuses a value that is not a string", () => {
    expect(validateAppName(42 as unknown as string)).toEqual(expect.any(String));
  });
});

describe("validateRedirectUri", () => {
  const ok = [
    "https://fleet.example/cb",
    "https://fleet.example",
    "https://fleet.example:8443/a/b?x=1&y=2",
    "https://fleet.example/cb?next=%2Fhome",
    "http://localhost:8787/cb",
    "http://localhost/cb",
    "http://127.0.0.1:3000/cb",
    "http://127.0.0.1/cb",
    "http://[::1]:3000/cb",
    "http://[::1]/cb",
    "https://localhost/cb",
    "https://" + "a".repeat(512 - "https://".length),
    // As Go's url.Parse: the port is digits of any value, possibly none.
    "https://fleet.example:99999/cb",
    "https://fleet.example:/cb",
    // '@' outside the authority is not userinfo.
    "https://fleet.example/a@b",
    "https://fleet.example/cb?u=a@b",
    // Go checks the path's escapes, not the query's.
    "https://fleet.example/cb?x=%zz",
    // A host may escape non-ASCII bytes, and https may use any IPv6 literal.
    "https://caf%C3%A9.example/cb",
    "https://[2001:db8::1]:8443/cb",
    "https://[0:0:0:0:0:0:0:1]/cb",
    "https://[::ffff:127.0.0.1]/cb",
  ];
  for (const v of ok) it(`accepts ${v}`, () => expect(validateRedirectUri(v)).toBeNull());

  const bad: Record<string, string> = {
    empty: "",
    "http on a public host": "http://example.com/cb",
    "http on a lookalike": "http://localhost.example.com/cb",
    "http on 127.0.0.2": "http://127.0.0.2/cb",
    "http on 0.0.0.0": "http://0.0.0.0/cb",
    "http on a localhost subdomain": "http://a.localhost/cb",
    // 3: the loopback check is an exact match on the hostname.
    "http on LOCALHOST (no case folding)": "http://LOCALHOST/cb",
    "http on Localhost": "http://Localhost:8787/cb",
    "http on a long-form ::1": "http://[0:0:0:0:0:0:0:1]/cb",
    "http on 127.1": "http://127.1/cb",
    "http on localhost.": "http://localhost./cb",
    fragment: "https://fleet.example/cb#frag",
    "empty fragment": "https://fleet.example/cb#",
    userinfo: "https://user:pw@fleet.example/cb",
    "user only": "https://user@fleet.example/cb",
    "empty userinfo": "https://@fleet.example/cb",
    "userinfo disguise": "https://fleet.example@evil.example/cb",
    relative: "/cb",
    "no scheme": "fleet.example/cb",
    "no host": "https:///cb",
    "port only": "https://:443/cb",
    opaque: "https:fleet.example",
    "custom scheme": "com.fleet.app://cb",
    ftp: "ftp://fleet.example/cb",
    javascript: "javascript:alert(1)",
    // 1: the prefix is http:// or https:// in lower case.
    "upper-case scheme": "HTTPS://fleet.example/cb",
    "mixed-case scheme": "Https://fleet.example/cb",
    "upper-case http": "HTTP://localhost/cb",
    // 2: printable ASCII only.
    space: "https://fleet.example/a b",
    newline: "https://fleet.example/cb\n",
    tab: "https://fleet.example/\tcb",
    DEL: "https://fleet.example/cb\u007f",
    backslash: "https://fleet.example\\@evil.example/cb",
    "non-ascii path": "https://fleet.example/é",
    "non-ascii host": "https://café.example/cb",
    "513 bytes": "https://" + "a".repeat(513 - "https://".length),
    "bad port": "https://fleet.example:abc/cb",
    "bad path escape": "https://fleet.example/%zz",
    "truncated path escape": "https://fleet.example/cb%2",
    "ASCII escape in the host": "https://fle%65t.example/cb",
    "bad host escape": "https://fleet%zz.example/cb",
    "brace in the host": "https://fle{e}t.example/cb",
    "unclosed IPv6 literal": "https://[::1/cb",
    "IPv4 in brackets": "https://[127.0.0.1]/cb",
    "not an IP in brackets": "https://[fleet.example]/cb",
    "junk after the brackets": "https://[::1]x/cb",
  };
  for (const [label, v] of Object.entries(bad)) {
    it(`refuses ${label}`, () => expect(validateRedirectUri(v)).toEqual(expect.any(String)));
  }

  it("refuses a value that is not a string", () => {
    expect(validateRedirectUri(undefined as unknown as string)).toEqual(expect.any(String));
  });
});

describe("appProfile", () => {
  const genesis = () =>
    buildAppGenesis({
      rotationKeys: [WALLET],
      verificationMethods: { signing: R1 },
      name: "Fleet Example",
      redirectUris: ["https://fleet.example/cb", "http://localhost:8787/cb"],
    });

  it("round-trips a built genesis, read as the operation", () => {
    expect(appProfile(genesis())).toEqual({
      name: "Fleet Example",
      redirectUris: ["https://fleet.example/cb", "http://localhost:8787/cb"],
    });
  });

  it("round-trips a built genesis, read as the resolved document", () => {
    expect(appProfile(toDocument("did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa", genesis()))).toEqual({
      name: "Fleet Example",
      redirectUris: ["https://fleet.example/cb", "http://localhost:8787/cb"],
    });
  });

  it("takes a DirectoryClient.resolve document as it is typed", () => {
    const doc: DidDocument = toDocument("did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa", genesis());
    expect(appProfile(doc)?.name).toBe("Fleet Example");
  });

  it("lists the redirect URIs in id order (1, 2, ... 10), not document order", () => {
    const services: Record<string, Svc> = { dimo_app: app() };
    for (let n = 1; n <= 10; n++) services[`dimo_redirect_${n}`] = redirect(`https://fleet.example/${n}`);
    const doc = toDocument("did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa", appOp(services));
    // Sorted by id the document lists dimo_redirect_10 before dimo_redirect_2.
    expect(doc.service.map((s) => s.id).slice(0, 3)).toEqual(["#dimo_app", "#dimo_redirect_1", "#dimo_redirect_10"]);
    expect(appProfile(doc)!.redirectUris).toEqual(
      Array.from({ length: 10 }, (_, i) => `https://fleet.example/${i + 1}`)
    );
  });

  it("is a name with no redirects, and ignores other services", () => {
    expect(appProfile(appOp({ dimo_app: app("Solo"), dimo_org_host: { type: "DimoOrgHost", endpoint: "x" } }))).toEqual(
      { name: "Solo", redirectUris: [] }
    );
  });

  it("is null when there is no dimo_app", () => {
    expect(appProfile({})).toBeNull();
    expect(appProfile({ service: [] })).toBeNull();
    expect(appProfile(toDocument("did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa", ORG))).toBeNull();
    expect(appProfile(byName("genesis-wallet-only"))).toBeNull();
    // As the directory's ReadProfile: no #dimo_app is no profile, whatever else is there.
    expect(appProfile(appOp({ other: app() }))).toBeNull();
    expect(appProfile(appOp({ dimo_redirect_1: redirect("https://fleet.example/cb") }))).toBeNull();
  });

  it("accepts service ids with or without the leading '#'", () => {
    expect(
      appProfile({
        service: [
          { id: "dimo_app", type: APP_SERVICE_TYPE, serviceEndpoint: "A" },
          { id: "#dimo_redirect_1", type: REDIRECT_SERVICE_TYPE, serviceEndpoint: "https://a.example/cb" },
        ],
      })
    ).toEqual({ name: "A", redirectUris: ["https://a.example/cb"] });
  });

  const invalid: Record<string, Record<string, Svc>> = {
    "a padded name": { dimo_app: app(" padded ") },
    "an empty name": { dimo_app: app("") },
    "a bidi override in the name": { dimo_app: app("Fleet‮") },
    "an http redirect on a public host": { dimo_app: app(), dimo_redirect_1: redirect("http://example.com/cb") },
    "a redirect with a fragment": { dimo_app: app(), dimo_redirect_1: redirect("https://fleet.example/cb#x") },
    "duplicate redirect endpoints": {
      dimo_app: app(),
      dimo_redirect_1: redirect("https://fleet.example/cb"),
      dimo_redirect_2: redirect("https://fleet.example/cb"),
    },
    // 4: the id and type rules go both ways.
    "dimo_app with another type": { dimo_app: { type: REDIRECT_SERVICE_TYPE, endpoint: "Fleet" } },
    "DimoApp under another id": { dimo_app: app(), other: app("Second") },
    "the redirect type under another id": { dimo_app: app(), callback: redirect("https://fleet.example/cb") },
    "a redirect id with another type": { dimo_app: app(), dimo_redirect_3: { type: "Other", endpoint: "https://a/" } },
    dimo_redirect_0: { dimo_app: app(), dimo_redirect_0: redirect("https://fleet.example/0") },
    dimo_redirect_01: { dimo_app: app(), dimo_redirect_01: redirect("https://fleet.example/1") },
    dimo_redirect_11: { dimo_app: app(), dimo_redirect_11: redirect("https://fleet.example/11") },
  };
  for (const [label, services] of Object.entries(invalid)) {
    it(`throws InvalidAppProfileError for ${label}`, () => {
      const op = appOp(services);
      for (const source of [op, toDocument("did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa", op)]) {
        let err: unknown;
        try {
          appProfile(source);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(InvalidAppProfileError);
        expect(err).toMatchObject({ code: "app_profile_invalid", name: "InvalidAppProfileError" });
      }
    });
  }

  it("throws for app services on a controlled DID (a car)", () => {
    const op = appOp({ dimo_app: app() }, { verificationMethods: {}, controlCommitment: CAR.controlCommitment! });
    expect(() => appProfile(op)).toThrow(InvalidAppProfileError);
    const doc = { ...toDocument("did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa", op), dimoControl: { era: 0 } };
    expect(() => appProfile(doc)).toThrow(InvalidAppProfileError);
  });

  it("throws for a document that lists one service id twice", () => {
    const doc = {
      service: [
        { id: "#dimo_app", type: APP_SERVICE_TYPE, serviceEndpoint: "A" },
        { id: "#dimo_app", type: APP_SERVICE_TYPE, serviceEndpoint: "B" },
      ],
    };
    expect(() => appProfile(doc)).toThrow(InvalidAppProfileError);
  });

  it("throws for a non-string endpoint on an app service", () => {
    const doc = { service: [{ id: "#dimo_app", type: APP_SERVICE_TYPE, serviceEndpoint: { name: "A" } }] };
    expect(() => appProfile(doc)).toThrow(InvalidAppProfileError);
  });
});

describe("assertAppDid", () => {
  const good = () =>
    appOp({
      dimo_app: app(),
      dimo_redirect_1: redirect("https://fleet.example/cb"),
      dimo_redirect_2: redirect("http://[::1]:8787/cb"),
    });

  it("accepts an app DID, with other services and keys beside the profile", () => {
    expect(policyCode(() => assertAppDid(good()))).toBeUndefined();
    const more = good();
    more.services.dimo_org_host = { type: "DimoOrgHost", endpoint: "https://org-host.example.com" };
    more.verificationMethods["device-2"] = WALLET;
    expect(policyCode(() => assertAppDid(more))).toBeUndefined();
  });

  it("accepts ten redirects and refuses an eleventh", () => {
    const services: Record<string, Svc> = { dimo_app: app() };
    for (let n = 1; n <= 10; n++) services[`dimo_redirect_${n}`] = redirect(`https://fleet.example/${n}`);
    expect(policyCode(() => assertAppDid(appOp(services)))).toBeUndefined();
    services.dimo_redirect_11 = redirect("https://fleet.example/11");
    expect(policyCode(() => assertAppDid(appOp(services)))).toBe("app_profile_invalid");
  });

  const cases: [string, () => UnsignedOperation, PolicyErrorCode][] = [
    ["no profile", () => appOp({}), "app_profile_invalid"],
    [
      "a redirect without dimo_app",
      () => appOp({ dimo_redirect_1: redirect("https://fleet.example/cb") }),
      "app_profile_invalid",
    ],
    ["a bad name", () => appOp({ dimo_app: app("Fleet​") }), "app_profile_invalid"],
    [
      "a bad redirect",
      () => appOp({ dimo_app: app(), dimo_redirect_1: redirect("http://example.com/cb") }),
      "app_profile_invalid",
    ],
    ["DimoApp under another id", () => appOp({ dimo_app: app(), x: app("B") }), "app_profile_invalid"],
    [
      "dimo_redirect_0",
      () => appOp({ dimo_app: app(), dimo_redirect_0: redirect("https://fleet.example/0") }),
      "app_profile_invalid",
    ],
    [
      "a control commitment",
      () => appOp({ dimo_app: app() }, { controlCommitment: CAR.controlCommitment! }),
      "services_not_allowed",
    ],
    ["no verification method", () => appOp({ dimo_app: app() }, { verificationMethods: {} }), "methods_required"],
    ["no rotation key", () => appOp({ dimo_app: app() }, { rotationKeys: [] }), "rotation_keys"],
    ["a rotation key that is not a did:key", () => appOp({ dimo_app: app() }, { rotationKeys: ["x"] }), "key_invalid"],
    [
      "a verification method that is not a did:key",
      () => appOp({ dimo_app: app() }, { verificationMethods: { signing: "did:key:zzz" } }),
      "key_invalid",
    ],
    [
      "an invalid fragment",
      () => appOp({ dimo_app: app() }, { verificationMethods: { "a b": R1 } }),
      "fragment_invalid",
    ],
    ["a tombstone", () => appOp({ dimo_app: app() }, { type: "plc_tombstone" }), "app_profile_invalid"],
  ];
  for (const [label, op, code] of cases) {
    it(`refuses ${label} (${code})`, () => expect(policyCode(() => assertAppDid(op()))).toBe(code));
  }
});

describe("the other policies still refuse app services", () => {
  const withApp = (op: UnsignedOperation): UnsignedOperation => ({
    ...structuredClone(op),
    services: { ...op.services, dimo_app: app() },
  });

  it("a person DID can't publish dimo_app, with or without a repository", () => {
    const person = withApp(byName("genesis-wallet-only"));
    expect(policyCode(() => assertPersonDid(person, WALLET))).toBe("services_not_allowed");
    expect(policyCode(() => assertPersonDid(person, WALLET, { repository: true }))).toBe("services_not_allowed");
    const withRepo = withApp(byName("person-update-add-org-host"));
    expect(policyCode(() => assertPersonDid(withRepo, WALLET, { repository: true }))).toBe("services_not_allowed");
    const redirectOnly = {
      ...byName("genesis-wallet-only"),
      services: { dimo_redirect_1: redirect("https://fleet.example/cb") },
    };
    expect(policyCode(() => assertPersonDid(redirectOnly, WALLET, { repository: true }))).toBe("services_not_allowed");
  });

  it("an org DID can't publish dimo_app", () => {
    expect(policyCode(() => assertOrgDid(withApp(ORG), ORG.rotationKeys[0]!))).toBe("services_not_allowed");
  });

  it("a car DID can't publish dimo_app", () => {
    expect(policyCode(() => assertCarDid(withApp(CAR), CAR.rotationKeys[0]!))).toBe("services_not_allowed");
  });
});
