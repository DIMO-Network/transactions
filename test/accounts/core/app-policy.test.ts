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
    "64 code points, 63 of them astral (127 UTF-16 units)": "A" + "🚗".repeat(63),
    "non-latin": "Флот 車",
    "inner whitespace": "a  b",
    "inner no-break space (Zs)": "Fleet\u00a0Example",
    "inner ideographic space (Zs)": "Fleet\u3000Example",
    emoji: "Road 🚗",
    // Added after review: a letter or number, no leading mark, at most 4 marks in a row.
    "letters and a number": "Fleet 42",
    "only a number": "42",
    "Vietnamese, precomposed": "Ti\u1ebfng Vi\u1ec7t",
    "Vietnamese, 2 marks on one letter": "Vie\u0323\u0302t",
    "Devanagari \u0915\u094d\u0937 (a virama between letters)": "\u0915\u094d\u0937",
    "4 marks in a row": "a\u0301\u0302\u0303\u0304",
    "a filler-free Hangul name": "\ud55c\uae00",
    "a mark after a space": "a \u0301b",
  };
  for (const [label, v] of Object.entries(ok)) {
    it(`accepts ${label}`, () => expect(validateAppName(v)).toBeNull());
  }

  const bad: Record<string, string> = {
    empty: "",
    "65 code points": "a".repeat(65),
    "65 code points, 64 of them astral": "A" + "🚗".repeat(64),
    "leading space": " Fleet",
    "trailing space": "Fleet ",
    "trailing newline": "Fleet\n",
    "trailing no-break space": "Fleet\u00a0",
    "leading ideographic space": "\u3000Fleet",
    "trailing NEL (Cc, White_Space)": "Fleet\u0085",
    "a lone surrogate (not valid UTF-8)": "Fleet\ud800",
    "a lone low surrogate": "\udc00Fleet",
    "bidi override RLO (Cf)": "Fleet\u202eExample",
    "bidi isolate LRI (Cf)": "Fleet\u2066Example",
    "left-to-right mark (Cf)": "Fleet\u200eExample",
    "zero-width space (Cf)": "Fleet\u200bExample",
    "zero-width joiner (Cf)": "Fleet\u200dExample",
    "byte order mark (Cf)": "\ufeffFleet",
    "soft hyphen (Cf)": "Fleet\u00adExample",
    "Arabic number sign (Cf)": "Fleet\u0600",
    "Mongolian vowel separator (Cf)": "Fleet\u180eExample",
    "language tag, astral (Cf)": "Fleet\u{e0001}Example",
    "NUL (Cc)": "Fleet\u0000",
    "tab inside (Cc)": "Fleet\tExample",
    "DEL (Cc)": "Fleet\u007fExample",
    "C1 control (Cc)": "Fleet\u0090Example",
    "line separator (Zl)": "Fleet\u2028Example",
    "paragraph separator (Zp)": "Fleet\u2029Example",
    // Added after review.
    "no letter or number (emoji only)": "🚗🚗",
    "no letter or number (punctuation only)": "!!!",
    "a lone Hangul filler U+3164": "\u3164",
    "a lone braille blank U+2800": "\u2800",
    "a lone Hangul choseong filler U+115F": "\u115f",
    "a lone Hangul jungseong filler U+1160": "\u1160",
    "a lone halfwidth Hangul filler U+FFA0": "\uffa0",
    "a filler inside a name": "Fleet\u3164Example",
    "a braille blank inside a name": "Fleet\u2800Example",
    "a lone combining acute U+0301": "\u0301",
    "a lone combining grapheme joiner U+034F": "\u034f",
    "a lone Khmer vowel inherent U+17B4": "\u17b4",
    "a leading mark": "\u0301Fleet",
    "a leading spacing mark (Mc)": "\u0903Fleet",
    "a leading enclosing mark (Me)": "\u20ddFleet",
    "5 marks in a row": "a\u0301\u0302\u0303\u0304\u0305",
    '"a" and 63 combining acutes': "a" + "\u0301".repeat(63),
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
    "https://fleet.example/" + "a".repeat(512 - "https://fleet.example/".length),
    // '@' outside the authority is not userinfo.
    "https://fleet.example/a@b",
    "https://fleet.example/cb?u=a@b",
  ];
  for (const v of ok) it(`accepts ${v}`, () => expect(validateRedirectUri(v)).toBeNull());

  const bad: Record<string, string> = {
    // The strict grammar (test/fixtures/redirect-uris.json) refuses what Go's url.Parse took.
    "port above 65535": "https://fleet.example:99999/cb",
    "empty port": "https://fleet.example:/cb",
    "bad escape in the query": "https://fleet.example/cb?x=%zz",
    "escaped host": "https://caf%C3%A9.example/cb",
    "IPv6 other than [::1]": "https://[2001:db8::1]:8443/cb",
    "long-form [::1] on https": "https://[0:0:0:0:0:0:0:1]/cb",
    "IPv4-mapped IPv6": "https://[::ffff:127.0.0.1]/cb",
    "single-label host of 504 chars": "https://" + "a".repeat(504),
    // The strict grammar (test/fixtures/redirect-uris.json) refuses what Go's url.Parse took.
    "port above 65535": "https://fleet.example:99999/cb",
    "empty port": "https://fleet.example:/cb",
    "bad escape in the query": "https://fleet.example/cb?x=%zz",
    "escaped host": "https://caf%C3%A9.example/cb",
    "IPv6 other than [::1]": "https://[2001:db8::1]:8443/cb",
    "long-form [::1] on https": "https://[0:0:0:0:0:0:0:1]/cb",
    "IPv4-mapped IPv6": "https://[::ffff:127.0.0.1]/cb",
    "single-label host of 504 chars": "https://" + "a".repeat(504),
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
    "a bidi override in the name": { dimo_app: app("Fleet\u202e") },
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
    ["a bad name", () => appOp({ dimo_app: app("Fleet\u200b") }), "app_profile_invalid"],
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
