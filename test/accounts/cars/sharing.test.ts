import { describe, expect, it } from "vitest";

import { carAccess, listShares, revokeShare, shareCar } from "../../../src/accounts/cars/index.js";
import type { ReadAbility } from "../../../src/accounts/core/index.js";
import { UsageError } from "../../../src/accounts/errors.js";
import { VECTOR_CAR_REVOKE_SINCE_SALT, VECTOR_CAR_SALT } from "../helpers.js";
import { GRANTEE, makeCtx, NOW, PERSON, VECTOR_CAR, vectorCarCtx } from "./fakes.js";

const VEH = "did:dimo:bbbbbbbbbbbbbbbbbbbbbbbb";
const base = { vehicle: VEH, to: GRANTEE, abilities: ["telemetry:read"] as ReadAbility[] };

describe("shareCar and a deleted car", () => {
  const opening = { controller: PERSON, era: 0, salt: VECTOR_CAR_SALT };
  it.each(["car-tombstone-soft", "car-tombstone-hard"])(
    "refuses a car deleted by %s, before writing (car_deleted)",
    async (t) => {
      const { ctx, orgHost } = await vectorCarCtx({ ops: ["car-genesis-k1-custody", t], openings: [opening] });
      const err = await shareCar(ctx, { ...base, vehicle: VECTOR_CAR }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UsageError);
      expect((err as UsageError).code).toBe("car_deleted");
      expect(orgHost.createRecord).not.toHaveBeenCalled();
    }
  );
  it("shares a live car (the verified log is read, not /control)", async () => {
    const { ctx, orgHost, directory } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [opening] });
    await shareCar(ctx, { ...base, vehicle: VECTOR_CAR });
    expect(directory.auditLog).toHaveBeenCalledTimes(1);
    expect(directory.control).not.toHaveBeenCalled();
    expect(orgHost.createRecord).toHaveBeenCalledTimes(1);
  });
  it("refuses a sold car, before writing (car_not_controlled)", async () => {
    const { ctx, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      openings: [opening],
    });
    const err = await shareCar(ctx, { ...base, vehicle: VECTOR_CAR }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).code).toBe("car_not_controlled");
    expect(orgHost.createRecord).not.toHaveBeenCalled();
  });
  it("refuses a car with no opening of the person's (car_not_controlled)", async () => {
    const { ctx, orgHost } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"] });
    const err = await shareCar(ctx, { ...base, vehicle: VECTOR_CAR }).catch((e: unknown) => e);
    expect((err as UsageError).code).toBe("car_not_controlled");
    expect(orgHost.createRecord).not.toHaveBeenCalled();
  });
  it("shares a car after the person's own revoke_since: they control the new era", async () => {
    const { ctx, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-revoke-since"],
      openings: [{ controller: PERSON, era: 1, salt: VECTOR_CAR_REVOKE_SINCE_SALT }],
    });
    await shareCar(ctx, { ...base, vehicle: VECTOR_CAR });
    expect(orgHost.createRecord).toHaveBeenCalledTimes(1);
  });
});

describe("shareCar", () => {
  it("writes a grant that listShares reads back", async () => {
    const { ctx, orgHost } = makeCtx();
    const validTo = new Date(NOW.getTime() + 3600_000);
    const r = await shareCar(ctx, { ...base, validTo, clients: ["did:dimo:eeeeeeeeeeeeeeeeeeeeeeee"] });
    expect(r.pending).toBe(false);
    expect(orgHost.createRecord).toHaveBeenCalledTimes(1);
    const shares = await listShares(ctx);
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({
      uri: r.uri,
      from: PERSON,
      to: GRANTEE,
      vehicle: VEH,
      abilities: ["telemetry:read"],
      purpose: "login",
      clients: ["did:dimo:eeeeeeeeeeeeeeeeeeeeeeee"],
    });
    expect(shares[0]!.validFrom.getTime()).toBe(NOW.getTime() - 60_000);
    expect(shares[0]!.validTo).toEqual(validTo);
  });

  it("sends a body with no uid", async () => {
    const { ctx, orgHost } = makeCtx();
    await shareCar(ctx, base);
    const body = orgHost.createRecord.mock.calls[0]![2] as Record<string, unknown>;
    expect("uid" in body).toBe(false);
  });

  it("sends each ability once, in first-seen order", async () => {
    const { ctx, orgHost } = makeCtx();
    await shareCar(ctx, { ...base, abilities: ["telemetry:read", "events:read", "telemetry:read"] as ReadAbility[] });
    const body = orgHost.createRecord.mock.calls[0]![2] as { abilities?: unknown };
    expect(JSON.stringify(body)).not.toMatch(/telemetry:read.*telemetry:read/);
    expect((await listShares(ctx))[0]!.abilities).toEqual(["telemetry:read", "events:read"]);
  });

  it("reports a parked write as pending", async () => {
    const { ctx, orgHost } = makeCtx();
    orgHost.createRecord.mockResolvedValueOnce({ uri: "at://x/y/z", pending: "p1" } as never);
    expect((await shareCar(ctx, base)).pending).toBe(true);
  });

  const bad: [string, Record<string, unknown>, string][] = [
    ["command:lock", { abilities: ["command:lock"] }, "ability_not_grantable"],
    ["no abilities", { abilities: [] }, "abilities_empty"],
    ["empty to", { to: "" }, "did_invalid"],
    ["non-did to", { to: "alice" }, "did_invalid"],
    ["non-did vehicle", { vehicle: "0x1" }, "did_invalid"],
    ["empty vehicle", { vehicle: "" }, "did_invalid"],
    ["non-did client", { clients: ["app"] }, "did_invalid"],
    ["empty client", { clients: [""] }, "did_invalid"],
    ["past validTo", { validTo: new Date(NOW.getTime() - 1) }, "validity_invalid"],
    ["validTo now", { validTo: new Date(NOW.getTime()) }, "validity_invalid"],
    ["invalid date", { validTo: new Date("nope") }, "validity_invalid"],
    ["non-date validTo", { validTo: "2030-01-01" }, "validity_invalid"],
    ["empty purpose", { purpose: "" }, "validity_invalid"],
    // The grantee exchanging the grant is the caller; dauth refuses a client assertion naming the caller.
    ["sharing with the person themselves", { to: PERSON }, "self_share"],
    ["clients naming the grantee", { clients: [GRANTEE] }, "client_is_grantee"],
    ["clients including the grantee", { clients: ["did:dimo:eeeeeeeeeeeeeeeeeeeeeeee", GRANTEE] }, "client_is_grantee"],
  ];
  it.each(bad)("%s throws UsageError before any request", async (_n, over, code) => {
    const { ctx, orgHost } = makeCtx();
    await expect(shareCar(ctx, { ...base, ...over } as never)).rejects.toMatchObject({ name: "UsageError", code });
    expect(orgHost.createRecord).not.toHaveBeenCalled();
    expect(orgHost.putRecord).not.toHaveBeenCalled();
  });
});

describe("revokeShare", () => {
  it("deletes the person's own grant", async () => {
    const { ctx, orgHost } = makeCtx();
    const { uri } = await shareCar(ctx, base);
    await revokeShare(ctx, uri);
    expect(orgHost.deleteRecord).toHaveBeenCalledWith(PERSON, "network.dimo.delegation", uri.split("/").pop());
    expect(await listShares(ctx)).toEqual([]);
  });
  it("refuses another person's URI", async () => {
    const { ctx, orgHost } = makeCtx();
    await expect(
      revokeShare(ctx, "at://did:dimo:ffffffffffffffffffffffff/network.dimo.delegation/3k1")
    ).rejects.toMatchObject({ code: "uri_foreign" });
    expect(orgHost.deleteRecord).not.toHaveBeenCalled();
  });
  it("refuses a URI of another collection or a malformed one", async () => {
    const { ctx, orgHost } = makeCtx();
    await expect(revokeShare(ctx, `at://${PERSON}/network.dimo.org.vehicleControl/x`)).rejects.toMatchObject({
      code: "uri_invalid",
    });
    await expect(revokeShare(ctx, "nonsense")).rejects.toMatchObject({ code: "uri_invalid" });
    expect(orgHost.deleteRecord).not.toHaveBeenCalled();
  });
});

describe("listShares and carAccess", () => {
  it("skips a record it cannot represent", async () => {
    const { ctx, orgHost } = makeCtx();
    await shareCar(ctx, base);
    await orgHost.putRecord(PERSON, "network.dimo.delegation", "weird", { permission: [] });
    expect(await listShares(ctx)).toHaveLength(1);
  });
  it("carAccess reads the org host", async () => {
    const { ctx, orgHost } = makeCtx();
    expect(await carAccess(ctx, VEH)).toHaveLength(1);
    expect(orgHost.vehicleAccess).toHaveBeenCalledWith(PERSON, VEH);
  });
});
