import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  type CarGrant,
  decodeCarGrant,
  decodeRelayGrant,
  encodeCarGrant,
  encodeRelayGrant,
  READ_ABILITIES,
  type ReadAbility,
  RELAY_ABILITY,
} from "../../../src/accounts/core/index.js";

type GoRecord = {
  from: string;
  to: string;
  basis: string[] | null;
  covers: { vehicle?: string };
  abilities: string[];
  validity: { from: string; to?: string };
  purpose?: string;
  clientAllowlist?: string[];
  createdAt: string;
};
const fixture = JSON.parse(readFileSync(new URL("../fixtures/odrl.json", import.meta.url), "utf8")) as {
  version: number;
  cases: { name: string; uri: string; record: GoRecord; odrl: Record<string, unknown> }[];
};

/** A Go delegation.Record as json.Marshal writes it (`"basis": null` included) to a CarGrant. */
function fromRecord(r: GoRecord): CarGrant {
  if ((r.basis ?? []).length > 0) throw new Error("fixture has a basis");
  const g: CarGrant = {
    from: r.from,
    to: r.to,
    vehicle: r.covers.vehicle as string,
    abilities: r.abilities as ReadAbility[],
    validFrom: new Date(r.validity.from),
    issuedAt: new Date(r.createdAt),
  };
  if (r.validity.to) g.validTo = new Date(r.validity.to);
  if (r.purpose) g.purpose = r.purpose;
  if (r.clientAllowlist) g.clients = r.clientAllowlist;
  return g;
}

const base: CarGrant = {
  from: "did:dimo:owner",
  to: "did:dimo:devorg",
  vehicle: "did:dimo:car",
  abilities: ["telemetry:read"],
  validFrom: new Date("2026-11-30T12:00:00Z"),
  issuedAt: new Date("2026-11-30T12:00:00Z"),
};
const URI = "at://did:dimo:owner/network.dimo.delegation/abc";
const clone = (o: unknown) => JSON.parse(JSON.stringify(o)) as any;
const goodOdrl = () => clone(encodeCarGrant(base, URI));
const perm = (o: any) => o.permission[0];

describe("ODRL codec against the Go fixture", () => {
  it("has the expected cases", () => {
    expect(fixture.version).toBe(1);
    expect(fixture.cases.map((c) => c.name)).toEqual([
      "minimal",
      "with-until",
      "with-purpose-and-client",
      "all-read-abilities",
      "validity-subsecond",
    ]);
  });
  for (const c of fixture.cases) {
    it(`${c.name}: encodes like Go and decodes back`, () => {
      const grant = fromRecord(c.record);
      const out = encodeCarGrant(grant, c.uri);
      expect(clone(out)).toEqual(c.odrl);
      expect(decodeCarGrant(c.odrl)).toEqual({ ...grant, uri: c.uri });
    });
  }
  for (const c of fixture.cases) {
    it(`${c.name}: without a uri the output has no uid and is otherwise the fixture`, () => {
      const out = clone(encodeCarGrant(fromRecord(c.record)));
      expect("uid" in out).toBe(false);
      const { uid: _uid, ...rest } = c.odrl as Record<string, unknown>;
      expect(out).toEqual(rest);
    });
  }
  it("READ_ABILITIES is the all-read-abilities case's data abilities, then summary:read", () => {
    const all = fixture.cases.find((c) => c.name === "all-read-abilities");
    expect([...READ_ABILITIES]).toEqual([...(all?.record.abilities ?? []), "summary:read"]);
  });
});

describe("summary:read, the buyer's ability after a sale", () => {
  it("encodes as Go's odrl.Action does (dimo:summary.read) and decodes back", () => {
    const o = clone(encodeCarGrant({ ...base, abilities: ["summary:read"] }, URI));
    expect(perm(o).action).toEqual(["dimo:summary.read"]);
    expect(decodeCarGrant(o).abilities).toEqual(["summary:read"]);
  });
});

describe("a relay's grant", () => {
  const at = new Date("2026-12-23T19:00:00Z");
  const grant = { from: "did:dimo:owner", to: "did:dimo:relay", vehicle: "did:dimo:car", validFrom: at, issuedAt: at };
  it("is the body in the relay's API notes, field for field", () => {
    expect(clone(encodeRelayGrant(grant))).toEqual({
      "@context": ["http://www.w3.org/ns/odrl.jsonld", "https://schema.dimo.zone/odrl/v1"],
      "@type": "Agreement",
      profile: "https://schema.dimo.zone/odrl/v1",
      assigner: "did:dimo:owner",
      assignee: "did:dimo:relay",
      permission: [
        {
          target: "did:dimo:car",
          "@type": "Asset",
          action: ["dimo:telemetry.write"],
          constraint: [{ leftOperand: "dateTime", operator: "gteq", rightOperand: "2026-12-23T19:00:00Z" }],
        },
      ],
      "dimo:redelegate": { mode: "none" },
      "dcterms:issued": "2026-12-23T19:00:00Z",
    });
  });
  it("gives that and nothing more, whatever else the caller passes", () => {
    const o = clone(encodeRelayGrant({ ...grant, abilities: ["telemetry:read"], clients: ["did:dimo:x"] } as never));
    expect(o).toEqual(clone(encodeRelayGrant(grant)));
  });
  it("reads back as a relay's grant, and never as one of a car's shares; nor the other way", () => {
    const o = { ...clone(encodeRelayGrant(grant)), uid: URI };
    expect(decodeRelayGrant(o)).toEqual({ ...grant, uri: URI });
    expect(() => decodeCarGrant(o)).toThrow(/telemetry.write/);
    expect(() => decodeRelayGrant(goodOdrl())).toThrow(/telemetry.read/);
    expect((READ_ABILITIES as readonly string[]).includes(RELAY_ABILITY)).toBe(false);
    expect(() => encodeCarGrant({ ...base, abilities: [RELAY_ABILITY as ReadAbility] })).toThrow();
  });
  it("one with an end, a purpose or clients is not the grant connectVehicle writes", () => {
    for (const extra of [
      { leftOperand: "dateTime", operator: "lteq", rightOperand: "2027-01-01T00:00:00Z" },
      { leftOperand: "purpose", operator: "eq", rightOperand: "x" },
      { leftOperand: "dimo:client", operator: "isAnyOf", rightOperand: ["did:dimo:x"] },
    ]) {
      const o = { ...clone(encodeRelayGrant(grant)), uid: URI };
      perm(o).constraint.push(extra);
      expect(() => decodeRelayGrant(o)).toThrow(/no end, purpose or clients/);
    }
  });
});

describe("time strings", () => {
  const at = (iso: string) => {
    const o = clone(
      encodeCarGrant({ ...base, validFrom: new Date(iso), validTo: new Date("2030-01-01T00:00:00Z") }, URI)
    );
    return perm(o).constraint[0].rightOperand;
  };
  it("trims the fraction like Go", () => {
    expect(at("2026-01-01T00:00:00.000Z")).toBe("2026-01-01T00:00:00Z");
    expect(at("2026-01-01T00:00:00.100Z")).toBe("2026-01-01T00:00:00.1Z");
    expect(at("2026-01-01T00:00:00.120Z")).toBe("2026-01-01T00:00:00.12Z");
    expect(at("2026-01-01T00:00:00.123Z")).toBe("2026-01-01T00:00:00.123Z");
  });
  it("keeps the milliseconds of a finer fraction", () => {
    const o = goodOdrl();
    perm(o).constraint[0].rightOperand = "2026-01-01T00:00:00.123456789Z";
    expect(decodeCarGrant(o).validFrom.toISOString()).toBe("2026-01-01T00:00:00.123Z");
  });
});

describe("encodeCarGrant refusals", () => {
  it("refuses an ability outside READ_ABILITIES", () => {
    expect(() => encodeCarGrant({ ...base, abilities: ["command:lock" as ReadAbility] }, URI)).toThrowError(
      expect.objectContaining({ code: "ability_not_grantable" })
    );
  });
  it("refuses no abilities", () => {
    expect(() => encodeCarGrant({ ...base, abilities: [] }, URI)).toThrowError(
      expect.objectContaining({ code: "abilities_empty" })
    );
  });
  it("refuses validTo <= validFrom", () => {
    for (const validTo of [base.validFrom, new Date(base.validFrom.getTime() - 1)]) {
      expect(() => encodeCarGrant({ ...base, validTo }, URI)).toThrowError(
        expect.objectContaining({ code: "validity_invalid" })
      );
    }
  });
});

describe("decodeCarGrant refusals", () => {
  const refuses = (o: unknown) =>
    expect(() => decodeCarGrant(o)).toThrowError(expect.objectContaining({ code: "odrl_unsupported" }));
  it("accepts what encode produces", () => {
    expect(decodeCarGrant(goodOdrl()).vehicle).toBe("did:dimo:car");
  });
  it("accepts an absent dimo:redelegate as none", () => {
    for (const c of fixture.cases) {
      const o = clone(c.odrl);
      delete o["dimo:redelegate"];
      expect(decodeCarGrant(o)).toEqual({ ...fromRecord(c.record), uri: c.uri });
    }
  });
  it("refuses any other redelegate content", () => {
    for (const r of [
      { mode: "attenuated" },
      { mode: "none", exclusive: true },
      { mode: "none", maxDepth: 1 },
      { mode: "none", grantees: ["x"] },
      {},
      "none",
    ]) {
      const o = goodOdrl();
      o["dimo:redelegate"] = r;
      refuses(o);
    }
  });
  it("refuses a tag target", () => {
    const o = goodOdrl();
    perm(o)["@type"] = "AssetCollection";
    refuses(o);
  });
  it("refuses duties", () => {
    const o = goodOdrl();
    o.obligation = [{ action: "compensate" }];
    refuses(o);
    const p = goodOdrl();
    perm(p).duty = [{ action: "compensate" }];
    refuses(p);
  });
  it("refuses dimo: profile terms other than dimo:client", () => {
    const o = goodOdrl();
    o["dimo:basis"] = ["at://x"];
    refuses(o);
    const d = goodOdrl();
    perm(d).constraint.push({ leftOperand: "dimo:dataTime", operator: "gteq", rightOperand: "2026-01-01T00:00:00Z" });
    refuses(d);
    const r = goodOdrl();
    r["dimo:redelegate"] = { mode: "attenuated", maxDepth: 1 };
    refuses(r);
    const e = goodOdrl();
    e["dimo:exclusive"] = ["dimo:telemetry.read"];
    refuses(e);
  });
  it("refuses a policy type other than Agreement", () => {
    for (const t of ["Set", "Offer", "Request"]) {
      const o = goodOdrl();
      o["@type"] = t;
      refuses(o);
    }
  });
  it("refuses an unknown action and a command ability", () => {
    for (const a of [
      "dimo:bogus.read",
      "dimo:command.lock",
      "telemetry.read",
      "dimo:telemetry:read",
      "dimo:telemetry.read.x",
    ]) {
      const o = goodOdrl();
      perm(o).action = [a];
      refuses(o);
    }
  });
  it("refuses other shapes encode cannot produce", () => {
    const mutate = (f: (o: any) => void) => {
      const o = goodOdrl();
      f(o);
      refuses(o);
    };
    refuses(null);
    refuses("x");
    mutate((o) => (o.prohibition = [{ target: "x", action: ["x"] }]));
    mutate((o) => (o.permission = [...o.permission, ...o.permission]));
    mutate((o) => (o["@context"] = ["http://www.w3.org/ns/odrl.jsonld", "https://evil.example/ctx"]));
    mutate((o) => (o.profile = "https://other"));
    mutate((o) => (o.extra = 1));
    mutate((o) => (perm(o).extra = 1));
    mutate((o) => (perm(o).constraint = []));
    mutate((o) => (perm(o).constraint[0].operator = "gt"));
    mutate((o) => perm(o).constraint.push(perm(o).constraint[0]));
    mutate((o) => perm(o).constraint.push({ leftOperand: "spatial", operator: "eq", rightOperand: "eu" }));
    mutate((o) => perm(o).constraint.push({ leftOperand: "dimo:client", operator: "isAnyOf", rightOperand: [] }));
    mutate((o) => perm(o).constraint.push({ leftOperand: "dimo:client", operator: "eq", rightOperand: ["a"] }));
    mutate((o) => (perm(o).constraint[0].rightOperand = "2026-01-01"));
    mutate((o) => (o["dcterms:issued"] = "yesterday"));
    mutate((o) => (perm(o).action = []));
    mutate((o) => delete o.uid);
  });
});
