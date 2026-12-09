import { describe, expect, it } from "vitest";

import {
  appProfile,
  buildAppGenesis,
  buildAppUpdate,
  buildGenesis,
  computeCid,
  deriveDid,
  encodeSigningPayload,
  PolicyError,
  type PolicyErrorCode,
  type UnsignedOperation,
} from "../../../src/accounts/core/index.js";
import vectors from "../fixtures/did-ops.json";

type Case = { name: string; unsigned: UnsignedOperation };
const byName = (n: string) => (vectors.cases as unknown as Case[]).find((c) => c.name === n)!.unsigned;
const WALLET = byName("genesis-wallet-only").rotationKeys[0]!;
const R1 = byName("genesis-wallet-r1-signing").verificationMethods.signing!;
const K1 = byName("genesis-wallet-k1-signing-alias").verificationMethods.signing!;
const ORG_HOST = { type: "DimoOrgHost", endpoint: "https://org-host.example.com" };

const policyCode = (fn: () => unknown): PolicyErrorCode | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return (e as PolicyError).code;
  }
  return undefined;
};

const genesisArgs = () => ({
  rotationKeys: [WALLET],
  verificationMethods: { signing: R1 },
  name: "Fleet Example",
  redirectUris: ["https://fleet.example/cb", "http://localhost:8787/cb"],
});

describe("buildAppGenesis", () => {
  it("publishes the name as dimo_app and the URIs as dimo_redirect_1..n", () => {
    const op = buildAppGenesis(genesisArgs());
    expect(op).toEqual({
      type: "plc_operation",
      rotationKeys: [WALLET],
      verificationMethods: { signing: R1 },
      alsoKnownAs: [],
      services: {
        dimo_app: { type: "DimoApp", endpoint: "Fleet Example" },
        dimo_redirect_1: { type: "DimoRedirectUri", endpoint: "https://fleet.example/cb" },
        dimo_redirect_2: { type: "DimoRedirectUri", endpoint: "http://localhost:8787/cb" },
      },
      prev: null,
    });
    expect(deriveDid(op)).toMatch(/^did:dimo:[a-z2-7]{24}$/);
    expect(encodeSigningPayload(op).length).toBeGreaterThan(0);
  });

  it("copies its inputs", () => {
    const args = genesisArgs();
    const op = buildAppGenesis(args);
    args.rotationKeys.push(K1);
    args.verificationMethods.signing = K1;
    args.redirectUris.push("https://other.example/cb");
    expect(op.rotationKeys).toEqual([WALLET]);
    expect(op.verificationMethods).toEqual({ signing: R1 });
    expect(appProfile(op)!.redirectUris).toHaveLength(2);
  });

  it("allows a name with no redirect URIs, and up to ten", () => {
    expect(appProfile(buildAppGenesis({ ...genesisArgs(), redirectUris: [] }))).toEqual({
      name: "Fleet Example",
      redirectUris: [],
    });
    const ten = Array.from({ length: 10 }, (_, i) => `https://fleet.example/${i + 1}`);
    const op = buildAppGenesis({ ...genesisArgs(), redirectUris: ten });
    expect(op.services.dimo_redirect_10).toEqual({ type: "DimoRedirectUri", endpoint: "https://fleet.example/10" });
    expect(appProfile(op)!.redirectUris).toEqual(ten);
  });

  const refused: [string, Partial<ReturnType<typeof genesisArgs>>, PolicyErrorCode][] = [
    ["a bad name", { name: " Fleet" }, "app_profile_invalid"],
    ["a bad redirect URI", { redirectUris: ["http://fleet.example/cb"] }, "app_profile_invalid"],
    ["a duplicate redirect URI", { redirectUris: ["https://a.example/", "https://a.example/"] }, "app_profile_invalid"],
    [
      "eleven redirect URIs",
      { redirectUris: Array.from({ length: 11 }, (_, i) => `https://fleet.example/${i}`) },
      "app_profile_invalid",
    ],
    ["no verification method", { verificationMethods: {} as { signing: string } }, "methods_required"],
    ["no rotation key", { rotationKeys: [] }, "rotation_keys"],
  ];
  for (const [label, over, code] of refused) {
    it(`refuses ${label} (${code})`, () => {
      expect(policyCode(() => buildAppGenesis({ ...genesisArgs(), ...over }))).toBe(code);
    });
  }
});

describe("buildAppUpdate", () => {
  /** An app head that also has another key and another service. */
  const head = () => {
    const op = buildAppGenesis({
      ...genesisArgs(),
      verificationMethods: { signing: R1, "device-2": K1 } as { signing: string },
      redirectUris: ["https://fleet.example/1", "https://fleet.example/2", "https://fleet.example/3"],
    });
    op.services.dimo_org_host = { ...ORG_HOST };
    op.alsoKnownAs = ["at://fleet.example"];
    return { cid: computeCid(op), op };
  };

  it("replaces the name, keeps every other key and service, and sets prev", () => {
    const current = head();
    const before = structuredClone(current.op);
    const op = buildAppUpdate(current, { name: "Fleet Renamed" });
    expect(op).toEqual({
      ...before,
      services: { ...before.services, dimo_app: { type: "DimoApp", endpoint: "Fleet Renamed" } },
      prev: current.cid,
    });
    expect(current.op).toEqual(before); // the head is not touched
  });

  it("replaces the redirect URIs (renumbered from 1) and keeps the name and other services", () => {
    const current = head();
    const op = buildAppUpdate(current, { redirectUris: ["http://127.0.0.1:3000/cb"] });
    expect(op.services).toEqual({
      dimo_app: { type: "DimoApp", endpoint: "Fleet Example" },
      dimo_redirect_1: { type: "DimoRedirectUri", endpoint: "http://127.0.0.1:3000/cb" },
      dimo_org_host: ORG_HOST,
    });
    expect(op.verificationMethods).toEqual({ signing: R1, "device-2": K1 });
    expect(op.rotationKeys).toEqual([WALLET]);
    expect(op.alsoKnownAs).toEqual(["at://fleet.example"]);
    expect(op.prev).toBe(current.cid);
  });

  it("can drop every redirect URI, or change both at once", () => {
    expect(appProfile(buildAppUpdate(head(), { redirectUris: [] }))).toEqual({
      name: "Fleet Example",
      redirectUris: [],
    });
    expect(appProfile(buildAppUpdate(head(), { name: "B", redirectUris: ["https://b.example/cb"] }))).toEqual({
      name: "B",
      redirectUris: ["https://b.example/cb"],
    });
  });

  it("with no change is the head with prev set", () => {
    const current = head();
    expect(buildAppUpdate(current, {})).toEqual({ ...current.op, prev: current.cid });
  });

  it("does not share objects with the head", () => {
    const current = head();
    const op = buildAppUpdate(current, {});
    op.services.dimo_org_host!.endpoint = "https://changed.example";
    op.verificationMethods.signing = K1;
    op.rotationKeys.push(K1);
    op.alsoKnownAs.push("x");
    expect(current.op.services.dimo_org_host).toEqual(ORG_HOST);
    expect(current.op.verificationMethods.signing).toBe(R1);
    expect(current.op.rotationKeys).toEqual([WALLET]);
    expect(current.op.alsoKnownAs).toEqual(["at://fleet.example"]);
  });

  it("refuses a result that breaks the rules", () => {
    expect(policyCode(() => buildAppUpdate(head(), { name: "" }))).toBe("app_profile_invalid");
    expect(policyCode(() => buildAppUpdate(head(), { redirectUris: ["https://a/#x"] }))).toBe("app_profile_invalid");
    const eleven = Array.from({ length: 11 }, (_, i) => `https://fleet.example/${i}`);
    expect(policyCode(() => buildAppUpdate(head(), { redirectUris: eleven }))).toBe("app_profile_invalid");
  });

  it("refuses a head that is not an app DID", () => {
    const person = buildGenesis({ walletKey: WALLET });
    expect(policyCode(() => buildAppUpdate({ cid: computeCid(person), op: person }, { name: "A" }))).toBe(
      "app_profile_invalid"
    );
  });
});

describe("buildAppUpdate on a DID with no profile yet", () => {
  /** A plain DID: rotation keys, one #signing, no services, no aliases (the v2 demo app's DID). */
  const plain = (over: Partial<UnsignedOperation> = {}): UnsignedOperation => ({
    type: "plc_operation",
    rotationKeys: [K1],
    verificationMethods: { signing: K1 },
    alsoKnownAs: [],
    services: {},
    prev: null,
    ...over,
  });
  const update = (op: UnsignedOperation, changes: Parameters<typeof buildAppUpdate>[1] = { name: "Demo App" }) =>
    buildAppUpdate({ cid: computeCid(op), op }, changes);

  it("gives a plain DID its first profile, keeping its keys and setting prev", () => {
    const head = plain();
    const op = update(head, { name: "Demo App", redirectUris: ["http://localhost:8787/cb"] });
    expect(op).toEqual({
      type: "plc_operation",
      rotationKeys: [K1],
      verificationMethods: { signing: K1 },
      alsoKnownAs: [],
      services: {
        dimo_app: { type: "DimoApp", endpoint: "Demo App" },
        dimo_redirect_1: { type: "DimoRedirectUri", endpoint: "http://localhost:8787/cb" },
      },
      prev: computeCid(head),
    });
    expect(appProfile(op)).toEqual({ name: "Demo App", redirectUris: ["http://localhost:8787/cb"] });
    // A later update treats it as an app.
    expect(appProfile(buildAppUpdate({ cid: computeCid(op), op }, { name: "Renamed" }))!.name).toBe("Renamed");
  });

  it("also with several rotation keys and an earlier prev", () => {
    const head = plain({ rotationKeys: [K1, WALLET], prev: "bafyprev" });
    expect(update(head).rotationKeys).toEqual([K1, WALLET]);
  });

  it("needs a name for the first profile", () => {
    expect(policyCode(() => update(plain(), { redirectUris: ["https://demo.example/cb"] }))).toBe(
      "app_profile_invalid"
    );
    expect(policyCode(() => update(plain(), {}))).toBe("app_profile_invalid");
  });

  it("refuses a person DID (#wallet), with or without a repository", () => {
    for (const name of [
      "genesis-wallet-only",
      "genesis-wallet-r1-signing",
      "update-add-device",
      "person-update-add-org-host",
      "person-update-add-dimo-org",
    ]) {
      expect(
        policyCode(() => update(byName(name))),
        name
      ).toBe("app_profile_invalid");
    }
    expect(policyCode(() => update(plain({ verificationMethods: { signing: K1, wallet: WALLET } })))).toBe(
      "app_profile_invalid"
    );
  });

  it("refuses an org DID", () => {
    for (const name of ["org-genesis", "org-update-add-dimo-org"]) {
      expect(
        policyCode(() => update(byName(name))),
        name
      ).toBe("app_profile_invalid");
    }
    // A #dimo_org key alone marks an org (or a person's repository), services or not.
    const dimoOrg = byName("org-update-add-dimo-org").verificationMethods.dimo_org!;
    expect(policyCode(() => update(plain({ verificationMethods: { signing: K1, dimo_org: dimoOrg } })))).toBe(
      "app_profile_invalid"
    );
  });

  it("refuses a car", () => {
    expect(policyCode(() => update(byName("car-genesis-k1-custody")))).toBe("services_not_allowed");
    expect(
      policyCode(() => update(plain({ controlCommitment: byName("car-genesis-k1-custody").controlCommitment! })))
    ).toBe("services_not_allowed");
  });

  it("refuses a DID that already carries any service", () => {
    expect(policyCode(() => update(plain({ services: { other: { type: "X", endpoint: "y" } } })))).toBe(
      "app_profile_invalid"
    );
    expect(policyCode(() => update(plain({ services: { dimo_org_host: ORG_HOST } })))).toBe("app_profile_invalid");
  });

  it("refuses a tombstone", () => {
    expect(policyCode(() => update(byName("tombstone")))).toBe("app_profile_invalid");
  });
});

describe("buildAppUpdate repairs a profile that breaks the rules", () => {
  const app = (services: UnsignedOperation["services"], over: Partial<UnsignedOperation> = {}): UnsignedOperation => ({
    type: "plc_operation",
    rotationKeys: [K1],
    verificationMethods: { signing: K1 },
    alsoKnownAs: [],
    services,
    prev: null,
    ...over,
  });
  const NAME = { type: "DimoApp", endpoint: "Fleet Example" };
  const uri = (endpoint: string) => ({ type: "DimoRedirectUri", endpoint });
  const update = (op: UnsignedOperation, changes: Parameters<typeof buildAppUpdate>[1]) =>
    buildAppUpdate({ cid: computeCid(op), op }, changes);
  const message = (fn: () => unknown): string => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(PolicyError);
      return (e as PolicyError).message;
    }
    return "";
  };

  it("repairs an invalid name", () => {
    const head = app({
      dimo_app: { type: "DimoApp", endpoint: "  " },
      dimo_redirect_1: uri("https://fleet.example/cb"),
    });
    const op = update(head, { name: "Fleet Example" });
    expect(appProfile(op)).toEqual({ name: "Fleet Example", redirectUris: ["https://fleet.example/cb"] });
  });

  it("repairs a bad redirect, keeping the name", () => {
    const head = app({ dimo_app: NAME, dimo_redirect_1: uri("https://Fleet.example/cb") });
    const op = update(head, { redirectUris: ["https://fleet.example/cb"] });
    expect(appProfile(op)).toEqual({ name: "Fleet Example", redirectUris: ["https://fleet.example/cb"] });
  });

  it("repairs a bad redirect by clearing them", () => {
    const head = app({ dimo_app: NAME, dimo_redirect_1: uri("https://fleet.example:99999/cb") });
    expect(appProfile(update(head, { redirectUris: [] }))).toEqual({ name: "Fleet Example", redirectUris: [] });
  });

  it("repairs a head with redirects and no dimo_app", () => {
    const head = app({ dimo_redirect_1: uri("https://fleet.example/cb") });
    expect(appProfile(update(head, { name: "Fleet Example" }))!.name).toBe("Fleet Example");
  });

  it("asks for a name when the current one is invalid and none is given", () => {
    const head = app({ dimo_app: { type: "DimoApp", endpoint: "" }, dimo_redirect_1: uri("https://fleet.example/cb") });
    expect(policyCode(() => update(head, {}))).toBe("app_profile_invalid");
    expect(policyCode(() => update(head, { redirectUris: [] }))).toBe("app_profile_invalid");
    expect(message(() => update(head, { redirectUris: [] }))).toMatch(/name/);
    const noName = app({ dimo_redirect_1: uri("https://fleet.example/cb") });
    expect(message(() => update(noName, {}))).toMatch(/name/);
  });

  it("asks for redirects (or an explicit clear) when a current one is invalid and none are given", () => {
    for (const bad of ["https://fleet.example/cb#frag", "https://exa<mple.com/", "https://fleet.example:99999/"]) {
      const head = app({ dimo_app: NAME, dimo_redirect_1: uri("https://fleet.example/ok"), dimo_redirect_2: uri(bad) });
      expect(
        policyCode(() => update(head, {})),
        bad
      ).toBe("app_profile_invalid");
      expect(
        policyCode(() => update(head, { name: "Renamed" })),
        bad
      ).toBe("app_profile_invalid");
      expect(
        message(() => update(head, { name: "Renamed" })),
        bad
      ).toMatch(/redirect/);
    }
  });

  it("asks for redirects when two current ones are the same", () => {
    const head = app({
      dimo_app: NAME,
      dimo_redirect_1: uri("https://a.example/"),
      dimo_redirect_2: uri("https://a.example/"),
    });
    expect(message(() => update(head, {}))).toMatch(/redirect/);
  });

  it("still validates the new profile", () => {
    const head = app({ dimo_app: { type: "DimoApp", endpoint: "" } });
    expect(policyCode(() => update(head, { name: "" }))).toBe("app_profile_invalid");
    expect(policyCode(() => update(head, { name: "Ok", redirectUris: ["https://Bad.example/"] }))).toBe(
      "app_profile_invalid"
    );
  });

  it("keeps a valid profile as it is", () => {
    const head = app({ dimo_app: NAME, dimo_redirect_1: uri("https://fleet.example/cb") });
    expect(update(head, {})).toEqual({ ...head, prev: computeCid(head) });
  });

  it("still refuses a controlled head, even with an app profile", () => {
    const controlCommitment = byName("car-genesis-k1-custody").controlCommitment!;
    const head = app({ dimo_app: { type: "DimoApp", endpoint: "" } }, { controlCommitment });
    expect(policyCode(() => update(head, { name: "Fleet Example" }))).toBe("services_not_allowed");
  });

  it("treats a head with app services as an app even with a #wallet or #dimo_org key", () => {
    const head = app(
      { dimo_app: { type: "DimoApp", endpoint: "" } },
      { verificationMethods: { signing: K1, wallet: WALLET, dimo_org: WALLET } }
    );
    const op = update(head, { name: "Fleet Example" });
    expect(op.verificationMethods).toEqual(head.verificationMethods);
    expect(appProfile(op)!.name).toBe("Fleet Example");
  });

  it("still refuses a head with other services and no app service", () => {
    expect(policyCode(() => update(app({ other: { type: "X", endpoint: "y" } }), { name: "A" }))).toBe(
      "app_profile_invalid"
    );
  });

  it("refuses a kept name or kept redirects of the wrong type, asking for an explicit value", () => {
    const wrongName = app({ dimo_app: { type: "Wrong", endpoint: "Fleet" } });
    expect(message(() => update(wrongName, {}))).toMatch(/pass a name/);
    expect(appProfile(update(wrongName, { name: "Fleet" }))!.name).toBe("Fleet");
    const wrongRedirect = app({ dimo_app: NAME, dimo_redirect_1: { type: "Wrong", endpoint: "https://a.example/" } });
    expect(message(() => update(wrongRedirect, {}))).toMatch(/pass redirectUris/);
    expect(appProfile(update(wrongRedirect, { redirectUris: [] }))!.redirectUris).toEqual([]);
  });

  it("renumbers kept redirects dimo_redirect_1..n in their current numeric order", () => {
    const head = app({
      dimo_app: NAME,
      dimo_redirect_3: uri("https://c.example/"),
      dimo_redirect_1: uri("https://a.example/"),
      dimo_redirect_10: uri("https://d.example/"),
    });
    const op = update(head, { name: "Renamed" });
    expect(op.services).toEqual({
      dimo_app: { type: "DimoApp", endpoint: "Renamed" },
      dimo_redirect_1: uri("https://a.example/"),
      dimo_redirect_2: uri("https://c.example/"),
      dimo_redirect_3: uri("https://d.example/"),
    });
  });

  it("replaces every app-ish service, out of range or mis-typed, and keeps the others", () => {
    const head = app({
      dimo_app: NAME,
      dimo_redirect_0: uri("https://zero.example/"),
      dimo_redirect_11: uri("https://eleven.example/"),
      dimo_redirect_01: uri("https://lead.example/"),
      stray: { type: "DimoRedirectUri", endpoint: "https://stray.example/" },
      other: { type: "X", endpoint: "y" },
    });
    expect(message(() => update(head, {}))).toMatch(/pass redirectUris/);
    const op = update(head, { redirectUris: ["https://a.example/"] });
    expect(op.services).toEqual({
      dimo_app: NAME,
      dimo_redirect_1: uri("https://a.example/"),
      other: { type: "X", endpoint: "y" },
    });
    // Replacing removes the wider set, but a head is classified as an app only by dimo_app or
    // dimo_redirect_1..10, so a head whose only app-like service is another one is refused.
    const typed = app({ typed: { type: "DimoApp", endpoint: "x" } });
    expect(policyCode(() => update(typed, { name: "Fleet" }))).toBe("app_profile_invalid");
    const eleven = app({ dimo_redirect_11: uri("https://a.example/") });
    expect(policyCode(() => update(eleven, { name: "Fleet" }))).toBe("app_profile_invalid");
  });

  it("refuses a #wallet DID whose only app-like service is out of range or under another id", () => {
    const verificationMethods = { signing: K1, wallet: WALLET };
    const cases: UnsignedOperation["services"][] = [
      { dimo_redirect_11: uri("https://a.example/") },
      { typed: { type: "DimoApp", endpoint: "x" } },
    ];
    for (const services of cases) {
      expect(policyCode(() => update(app(services, { verificationMethods }), { name: "Fleet" }))).toBe(
        "app_profile_invalid"
      );
    }
  });

  it("says what to pass when kept redirects repeat", () => {
    const head = app({
      dimo_app: NAME,
      dimo_redirect_1: uri("https://a.example/"),
      dimo_redirect_2: uri("https://a.example/"),
    });
    expect(message(() => update(head, {}))).toMatch(/repeat.*pass redirectUris, or \[\] to clear/);
  });

  it("refuses kept redirects when any redirect-like service is out of range, mis-typed or under another id", () => {
    const extras: UnsignedOperation["services"][] = [
      { dimo_redirect_11: uri("https://a.example/") },
      { dimo_redirect_0: uri("https://a.example/") },
      { dimo_redirect_2: { type: "Wrong", endpoint: "https://a.example/" } },
      { stray: uri("https://a.example/") },
    ];
    for (const extra of extras) {
      const head = app({ dimo_app: NAME, dimo_redirect_1: uri("https://ok.example/"), ...extra });
      expect(
        message(() => update(head, {})),
        JSON.stringify(extra)
      ).toMatch(/pass redirectUris, or \[\] to clear/);
      expect(update(head, { redirectUris: [] }).services).toEqual({ dimo_app: NAME });
    }
  });

  it("removes a DimoApp-typed service under another id without refusing the kept name", () => {
    const head = app({
      dimo_app: NAME,
      typed: { type: "DimoApp", endpoint: "Other" },
      keep: { type: "X", endpoint: "y" },
    });
    expect(update(head, {}).services).toEqual({ dimo_app: NAME, keep: { type: "X", endpoint: "y" } });
  });
});
