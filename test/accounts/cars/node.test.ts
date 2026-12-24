import { describe, expect, it, vi } from "vitest";

import {
  acceptTransfer,
  addCar,
  claimCar,
  connectVehicle,
  DELEGATION,
  deleteCar,
  disconnectVehicle,
  listCars,
  listShares,
  moveCar,
  relayGrantKey,
  sellCar,
  shareCar,
  startTransfer,
  VehicleConnectError,
  VehicleDisconnectError,
} from "../../../src/accounts/cars/index.js";
import { carNodeAddress, encodeSigningPayload, type Operation } from "../../../src/accounts/core/index.js";
import {
  DidNotFoundError,
  DirectoryUnavailableError,
  HeadMovedError,
  NetworkError,
} from "../../../src/accounts/errors.js";
import { OrgHostError } from "../../../src/accounts/orghost/client.js";
import { vector } from "../helpers.js";
import { account, type Events, fakeDirectory, freshPersonLog, GRANTEE, NOW, PERSON } from "./fakes.js";

const RELAY = "did:dimo:rrrrrrrrrrrrrrrrrrrrrrrr";
const OTHER = vector("genesis-wallet-k1-signing-alias").did;
const NODE = "https://nodes.acme.com";

/** A person with one car, and a relay that writes what it is asked into `events`. */
async function world() {
  const events: Events = [];
  const directory = fakeDirectory(events, freshPersonLog());
  const a = account(PERSON, directory, events, 0x2000);
  const { did: car } = await addCar(a.ctx);
  events.length = 0;
  directory.submit.mockClear();
  a.orgHost.putRecord.mockClear();
  const link = vi.fn(async () => {
    events.push("link");
    return { address: NODE };
  });
  const unlink = vi.fn(async () => {
    events.push("unlink");
  });
  const head = (): Operation => directory.logs.get(car)!.at(-1)!;
  const connect = { vehicle: car, relay: RELAY, address: NODE, link };
  const disconnect = { vehicle: car, relay: RELAY, address: NODE, unlink };
  return { events, directory, a, car, link, unlink, head, connect, disconnect };
}

const failure = async (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined).catch((e: unknown) => e);

describe("connectVehicle", () => {
  it("writes the grant, then the relay's link, and publishes the address last", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.events).toEqual([`put ${DELEGATION}`, "link", "submit car"]);
    expect(w.head()).toMatchObject({
      type: "plc_operation",
      services: { dimo_storage: { type: "DimoStorageNode", endpoint: NODE } },
    });
    const [org, collection, key, body] = w.a.orgHost.putRecord.mock.calls.at(-1)!;
    expect([org, collection, key]).toEqual([PERSON, DELEGATION, relayGrantKey(RELAY, w.car)]);
    expect(body).toMatchObject({
      assigner: PERSON,
      assignee: RELAY,
      permission: [
        {
          target: w.car,
          action: ["dimo:telemetry.write"],
          constraint: [{ leftOperand: "dateTime", operator: "gteq", rightOperand: "2026-11-30T11:59:59Z" }],
        },
      ],
      "dimo:redelegate": { mode: "none" },
    });
  });

  it("uses dimocli's key for the grant, so either tool finds the other's", () => {
    expect(relayGrantKey("did:dimo:rrr", "did:dimo:ccc")).toBe("relay-rrr-ccc");
  });

  it("again changes nothing and only asks the relay", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    w.events.length = 0;
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.events).toEqual(["link"]);
  });

  it.each([
    ["the grant", 1],
    ["the link", 2],
  ])("stopped after %s, nothing is public, and the next call finishes", async (_n, done) => {
    const w = await world();
    // The tab closes: whatever comes next never answers.
    const never = new Promise<never>(() => {});
    if (done === 1) w.link.mockReturnValueOnce(never);
    else w.directory.submit.mockReturnValueOnce(never);
    void connectVehicle(w.a.ctx, w.connect);
    await vi.waitFor(() => expect(done === 1 ? w.link : w.directory.submit).toHaveBeenCalled());
    expect(carNodeAddress(w.head())).toBeNull();
    expect(w.directory.logs.get(w.car)).toHaveLength(1);

    w.events.length = 0;
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.events).toEqual(["link", "submit car"]);
    expect(carNodeAddress(w.head())).toBe(NODE);
  });

  it("a relay that refuses: VehicleConnectError at the link, with its error, and nothing public", async () => {
    const w = await world();
    const refused = new Error("node-full");
    w.link.mockRejectedValueOnce(refused);
    const err = await failure(connectVehicle(w.a.ctx, w.connect));
    expect(err).toBeInstanceOf(VehicleConnectError);
    expect(err).toMatchObject({ code: "vehicle_connect_failed", step: "link", vehicle: w.car, cause: refused });
    expect(w.directory.logs.get(w.car)).toHaveLength(1);
  });

  it("a relay that answers another address than the person agreed to: nothing is published", async () => {
    const w = await world();
    w.link.mockResolvedValueOnce({ address: "https://nodes.evil.example" });
    const err = await failure(connectVehicle(w.a.ctx, w.connect));
    expect(err).toMatchObject({ step: "link", cause: { code: "node_address_changed" } });
    expect(w.directory.logs.get(w.car)).toHaveLength(1);
  });

  it("a grant the org host parks or refuses stops at the grant: the relay isn't asked", async () => {
    const w = await world();
    w.a.orgHost.putRecord.mockResolvedValueOnce({ uri: "at://x", pending: "p1" } as never);
    expect(await failure(connectVehicle(w.a.ctx, w.connect))).toMatchObject({
      step: "grant",
      cause: { code: "write_pending" },
    });
    w.a.orgHost.putRecord.mockRejectedValueOnce(new OrgHostError(403, "no"));
    expect(await failure(connectVehicle(w.a.ctx, w.connect))).toMatchObject({ step: "grant" });
    expect(w.link).not.toHaveBeenCalled();
  });

  it("writes the grant again when it was revoked, or when something else is under its key", async () => {
    const w = await world();
    // The first read is the car's opening, the second the grant.
    w.a.orgHost.getRecord.mockImplementationOnce(async (_o, c, k) => w.a.orgHost.store.get(c)?.get(k) ?? null);
    w.a.orgHost.getRecord.mockRejectedValueOnce(new OrgHostError(410, "record is tombstoned", "tombstoned"));
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.events[0]).toBe(`put ${DELEGATION}`);

    const key = relayGrantKey(RELAY, w.car);
    const good = w.a.orgHost.store.get(DELEGATION)!.get(key)!;
    const record = structuredClone(good.record) as { permission: { action: string[] }[] };
    record.permission[0]!.action = ["dimo:telemetry.read"];
    w.a.orgHost.store.get(DELEGATION)!.set(key, { ...good, record });
    w.events.length = 0;
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.events).toEqual([`put ${DELEGATION}`, "link"]);
  });

  it("writes the grant again when the stored one hasn't started yet", async () => {
    const w = await world();
    const start = w.a.ctx.now!;
    w.a.ctx.now = () => new Date(start().getTime() + 3_600_000);
    w.link.mockRejectedValueOnce(new Error("stopped here"));
    await failure(connectVehicle(w.a.ctx, w.connect));
    w.a.ctx.now = start;
    w.events.length = 0;
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.events).toEqual([`put ${DELEGATION}`, "link", "submit car"]);
  });

  it("publishes again over an entry of another type that names the same address", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    const { sig, ...head } = w.head();
    void sig;
    const odd = { ...head, services: { dimo_storage: { type: "Other", endpoint: NODE } } };
    const [key] = await w.a.ctx.custody.keys();
    const signed = { ...odd, sig: await key!.sign(encodeSigningPayload(odd)) };
    w.directory.logs.set(w.car, [...w.directory.logs.get(w.car)!.slice(0, -1), signed]);
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.head().services).toEqual({ dimo_storage: { type: "DimoStorageNode", endpoint: NODE } });
  });

  it("moves a car to another node: the new address replaces the old one", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    const next = "https://nodes.other.example";
    await connectVehicle(w.a.ctx, { ...w.connect, address: next, link: async () => ({ address: next }) });
    expect(w.head().services).toEqual({ dimo_storage: { type: "DimoStorageNode", endpoint: next } });
  });

  it("asks again for a car the directory doesn't know yet", async () => {
    const w = await world();
    w.directory.auditLog.mockRejectedValueOnce(new DidNotFoundError(w.car));
    w.directory.auditLog.mockRejectedValueOnce(new DidNotFoundError(w.car));
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.a.sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
  });

  it("a lost answer to the address counts once the log shows it; a moved head is read again", async () => {
    const w = await world();
    const submit = w.directory.submit.getMockImplementation()!;
    w.directory.submit.mockImplementationOnce(async (did, op) => {
      await submit(did, op);
      throw new NetworkError("directory", new Error("gone"));
    });
    await connectVehicle(w.a.ctx, w.connect);
    expect(w.directory.logs.get(w.car)).toHaveLength(2);

    const b = await world();
    b.directory.submit.mockRejectedValueOnce(new HeadMovedError());
    await connectVehicle(b.a.ctx, b.connect);
    expect(carNodeAddress(b.head())).toBe(NODE);
  });

  it("an address that couldn't be published says so", async () => {
    const w = await world();
    w.directory.submit.mockRejectedValueOnce(new DirectoryUnavailableError("down", 503));
    expect(await failure(connectVehicle(w.a.ctx, w.connect))).toMatchObject({ step: "address" });
  });

  it("refuses before anything is written: a car that isn't the person's, bad DIDs and addresses", async () => {
    const w = await world();
    const b = account(OTHER, w.directory, w.events, 0x3000);
    expect(await failure(connectVehicle(b.ctx, w.connect))).toMatchObject({ code: "car_unknown" });
    await moveCar(w.a.ctx, b.ctx, w.car);
    w.events.length = 0;
    expect(await failure(connectVehicle(w.a.ctx, w.connect))).toMatchObject({ code: "car_not_controlled" });
    for (const [over, code] of [
      [{ vehicle: "did:erc721:137:0x1:5" }, "did_invalid"],
      [{ relay: "did:dimo:placeholder" }, "did_invalid"],
      [{ relay: PERSON }, "self_share"],
      [{ address: "https://nodes.acme.com/" }, "node_address_invalid"],
      [{ address: "http://nodes.acme.com" }, "node_address_invalid"],
    ] as const) {
      expect(await failure(connectVehicle(w.a.ctx, { ...w.connect, ...over }))).toMatchObject({ code });
    }
    expect(w.events).toEqual([]);
    expect(w.link).not.toHaveBeenCalled();
  });

  it("grants one ability over one car to one DID: it is no share, and shareCar still refuses it", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    expect(await listShares(w.a.ctx)).toEqual([]);
    expect(w.a.orgHost.store.get(DELEGATION)!.size).toBe(1);
    expect(
      await failure(shareCar(w.a.ctx, { vehicle: w.car, to: RELAY, abilities: ["telemetry:write" as never] }))
    ).toMatchObject({ code: "ability_not_grantable" });
  });
});

describe("disconnectVehicle", () => {
  it("deletes the link first, then the address, then the grant; again it is quiet", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    w.events.length = 0;
    await disconnectVehicle(w.a.ctx, w.disconnect);
    expect(w.events).toEqual(["unlink", "submit car", `delete ${DELEGATION}`]);
    expect(w.head().services).toEqual({});
    expect(w.a.orgHost.store.get(DELEGATION)!.size).toBe(0);
    await disconnectVehicle(w.a.ctx, w.disconnect);
    expect(w.directory.logs.get(w.car)).toHaveLength(3);
  });

  it.each([
    ["the address", ["address"]],
    ["the grant", ["grant"]],
    ["both", ["address", "grant"]],
    ["the link", ["link"]],
    ["everything", ["link", "address", "grant"]],
  ])("goes on past a failure and says what is left: %s", async (_n, left) => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    if (left.includes("link")) w.unlink.mockRejectedValueOnce(new Error("relay down"));
    if (left.includes("address")) w.directory.submit.mockRejectedValueOnce(new Error("directory down"));
    if (left.includes("grant")) w.a.orgHost.deleteRecord.mockRejectedValueOnce(new Error("org host down"));
    const err = await failure(disconnectVehicle(w.a.ctx, w.disconnect));
    expect(err).toBeInstanceOf(VehicleDisconnectError);
    expect((err as VehicleDisconnectError).left).toEqual(left);
    expect(w.unlink).toHaveBeenCalledTimes(1);
    expect(carNodeAddress(w.head())).toBe(left.includes("address") ? NODE : null);
    expect(w.a.orgHost.store.get(DELEGATION)!.size).toBe(left.includes("grant") ? 1 : 0);
    // The same call finishes the rest.
    await disconnectVehicle(w.a.ctx, w.disconnect);
    expect(carNodeAddress(w.head())).toBeNull();
    expect(w.a.orgHost.store.get(DELEGATION)!.size).toBe(0);
  });

  it("leaves another node's address alone, and any with null", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    await disconnectVehicle(w.a.ctx, { ...w.disconnect, address: "https://nodes.other.example" });
    expect(carNodeAddress(w.head())).toBe(NODE);
    await disconnectVehicle(w.a.ctx, { ...w.disconnect, address: null });
    expect(carNodeAddress(w.head())).toBe(NODE);
  });

  it("a car deleted since has no address to take away: the link and the grant go", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    await deleteCar(w.a.ctx, { car: w.car, mode: "soft" });
    w.events.length = 0;
    await disconnectVehicle(w.a.ctx, w.disconnect);
    expect(w.events).toEqual(["unlink", `delete ${DELEGATION}`]);
  });
});

describe("a car with an address", () => {
  it("moves to the owner's other account, address and all", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    await shareCar(w.a.ctx, { vehicle: w.car, to: GRANTEE, abilities: ["telemetry:read"] });
    const b = account(OTHER, w.directory, w.events, 0x3000);
    expect(await moveCar(w.a.ctx, b.ctx, w.car)).toMatchObject({ reissued: 1 });
    expect(w.head()).toMatchObject({ type: "dimo_move", services: { dimo_storage: { endpoint: NODE } } });
    // The relay's grant was the old account's word, so nothing goes out until the new one agrees.
    expect(b.orgHost.store.get(DELEGATION)!.has(relayGrantKey(RELAY, w.car))).toBe(false);
    await connectVehicle(b.ctx, w.connect);
    await disconnectVehicle(b.ctx, w.disconnect);
    expect(w.head().services).toEqual({});
  });

  it("the old account's disconnect is done with the link and the grant: the address is the new one's", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    const b = account(OTHER, w.directory, w.events, 0x3000);
    await moveCar(w.a.ctx, b.ctx, w.car);
    w.events.length = 0;
    await disconnectVehicle(w.a.ctx, w.disconnect);
    expect(w.events).toEqual(["unlink", `delete ${DELEGATION}`]);
    expect(carNodeAddress(w.head())).toBe(NODE);
  });

  it("the new account's disconnect isn't done while its read of the directory is behind the move", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    const b = account(OTHER, w.directory, w.events, 0x3000);
    const before = w.directory.logs.get(w.car)!;
    await moveCar(w.a.ctx, b.ctx, w.car);
    const moved = w.directory.logs.get(w.car)!;
    w.directory.logs.set(w.car, before);
    const err = (await failure(disconnectVehicle(b.ctx, w.disconnect))) as VehicleDisconnectError;
    expect(err.left).toEqual(["address"]);
    w.directory.logs.set(w.car, moved);
    await disconnectVehicle(b.ctx, w.disconnect);
    expect(carNodeAddress(w.head())).toBeNull();
  });

  it("is sold without it, and the buyer can choose a node of their own", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    const b = account(OTHER, w.directory, w.events, 0x3000);
    const acceptance = await acceptTransfer(b.ctx, await startTransfer(w.a.ctx, w.car));
    await sellCar(w.a.ctx, w.car, acceptance, { erasable: true });
    expect(w.head()).toMatchObject({
      type: "dimo_transfer",
      services: { dimo_prior_era: { type: "DimoPriorEraMode", endpoint: "erasable" } },
    });
    expect(await claimCar(b.ctx, w.car)).toMatchObject({ state: "active" });
    // The seller stopping late signs nothing for the buyer's car.
    w.events.length = 0;
    await disconnectVehicle(w.a.ctx, w.disconnect);
    expect(w.events).toEqual(["unlink", `delete ${DELEGATION}`]);

    const next = "https://nodes.buyer.example";
    const late = new Date(NOW.getTime() + 60_000);
    b.ctx.now = () => late;
    await connectVehicle(b.ctx, { ...w.connect, address: next, link: async () => ({ address: next }) });
    expect(w.head().services).toEqual({ dimo_storage: { type: "DimoStorageNode", endpoint: next } });
    expect((await listCars(b.ctx))[0]).toMatchObject({ state: "active" });
  });

  it("can be deleted", async () => {
    const w = await world();
    await connectVehicle(w.a.ctx, w.connect);
    await deleteCar(w.a.ctx, { car: w.car, mode: "hard" });
    expect(w.head()).toMatchObject({ type: "plc_tombstone", services: { dimo_delete: { endpoint: "hard" } } });
  });
});
