import { utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vitest";

import { erasOf } from "../../../src/accounts/cars/car-log.js";
import {
  acceptTransfer,
  addCar,
  claimCar,
  decodeTransferAcceptance,
  decodeTransferStart,
  deleteCar,
  encodeTransferAcceptance,
  encodeTransferStart,
  listCars,
  listShares,
  SALE_SUMMARY_PURPOSE,
  sellCar,
  shareCar,
  startTransfer,
  type TransferAcceptance,
  VEHICLE_CONTROL,
} from "../../../src/accounts/cars/index.js";
import {
  computeCid,
  controlCommitment,
  type ControlOpening,
  custodyAcceptanceText,
  type Operation,
  signCustodyAcceptance,
} from "../../../src/accounts/core/index.js";
import {
  DeactivatedError,
  DirectoryRejectedError,
  HeadMovedError,
  InvalidDidError,
  NetworkError,
} from "../../../src/accounts/errors.js";
import { vector } from "../helpers.js";
import { account, BUYER, type Events, fakeDirectory, freshPersonLog, PERSON, VECTOR_CAR } from "./fakes.js";

/** A third person: another buyer. */
const THIRD = vector("genesis-wallet-k1-signing-alias").did;
const DELEGATION_EVENTS = (events: Events) => events.filter((e) => e.endsWith("network.dimo.delegation"));

/** The seller (PERSON) with a car it added, and a buyer (BUYER), on one directory. */
async function sellerAndBuyer() {
  const events: Events = [];
  const directory = fakeDirectory(events, freshPersonLog());
  const seller = account(PERSON, directory, events, 0x2000);
  const buyer = account(BUYER, directory, events, 0x3000);
  const { did: car } = await addCar(seller.ctx);
  events.length = 0;
  return { events, directory, seller, buyer, car };
}

type Party = Awaited<ReturnType<typeof sellerAndBuyer>>["seller"];

/** Steps 1 and 2 as two devices run them: each side reads the other's code. */
async function accepted(seller: Party, buyer: Party, car: string): Promise<TransferAcceptance> {
  const start = decodeTransferStart(encodeTransferStart(await startTransfer(seller.ctx, car)));
  return decodeTransferAcceptance(encodeTransferAcceptance(await acceptTransfer(buyer.ctx, start)));
}

const openingOf = (p: Party, car: string) => p.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;

describe("the three-step sale", () => {
  it("sale protected: buyer active, seller sold, summary grant covers the seller era", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const genesis = directory.logs.get(car)![0]!;

    // 1. The seller's code names the car and its current era.
    const start = await startTransfer(seller.ctx, car);
    expect(start).toEqual({ car, era: 0 });
    expect(events).toEqual([]); // nothing written

    // 2. The buyer writes its opening for the next era, then its new key accepts the transfer.
    const acceptance = await acceptTransfer(buyer.ctx, decodeTransferStart(encodeTransferStart(start)));
    const key = buyer.keys.made[0]!;
    expect(buyer.keys.made).toHaveLength(1);
    const opening = openingOf(buyer, car);
    expect(opening).toMatchObject({ controller: BUYER, era: 1 });
    expect(acceptance).toEqual({
      car,
      to: BUYER,
      era: 1,
      custodyKey: key.didKey,
      commitment: controlCommitment(opening),
      proof: expect.any(String),
    });
    expect(key.sign).toHaveBeenCalledWith(
      utf8ToBytes(
        custodyAcceptanceText({ car, to: BUYER, era: 1, kind: "transfer", commitment: acceptance.commitment })
      )
    );
    expect(events).toEqual(["put network.dimo.org.vehicleControl"]);
    events.length = 0;

    // 3. The seller sells: the summary grant first, while the car is still the seller's, then the transfer.
    const sale = await sellCar(seller.ctx, car, decodeTransferAcceptance(encodeTransferAcceptance(acceptance)), {
      erasable: false,
    });
    expect(sale).toEqual({
      car,
      era: 1,
      summaryGrant: expect.stringMatching(/^at:\/\/.+\/network\.dimo\.delegation\//),
    });
    expect(events).toEqual(["create network.dimo.delegation", "submit car"]);

    const transfer = directory.logs.get(car)!.at(-1)!;
    expect(transfer).toMatchObject({
      type: "dimo_transfer",
      rotationKeys: [key.didKey],
      services: { dimo_prior_era: { type: "DimoPriorEraMode", endpoint: "protected" } },
      controlCommitment: acceptance.commitment,
      effectiveAt: "2026-11-30T12:00:00Z",
      prev: computeCid(genesis),
    });
    expect(erasOf(await directory.auditLog(car)).map((e) => [e.number, e.openedBy])).toEqual([
      [0, "genesis"],
      [1, "protected_transfer"],
    ]);

    // The summary grant: the seller's, to the buyer, summary:read alone, open-ended and valid from
    // before the sale, so (retainHistory, the org host's default) it covers the seller's era.
    const grants = await listShares(seller.ctx);
    expect(grants).toHaveLength(1);
    const g = grants[0]!;
    expect(g).toMatchObject({
      uri: sale.summaryGrant,
      from: PERSON,
      to: BUYER,
      vehicle: car,
      abilities: ["summary:read"],
      purpose: SALE_SUMMARY_PURPOSE,
    });
    expect(SALE_SUMMARY_PURPOSE).toBe("sale-summary");
    expect(g.validTo).toBeUndefined();
    expect(g.clients).toBeUndefined();
    expect(g.validFrom.getTime()).toBeLessThan(Date.parse(transfer.effectiveAt!));

    // The buyer claims the car; the seller's lists as sold.
    expect(await claimCar(buyer.ctx, car)).toEqual({ did: car, finished: true, state: "active" });
    expect(await listCars(buyer.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
    expect(await listCars(seller.ctx)).toEqual([{ did: car, finished: true, state: "sold" }]);
    await expect(
      shareCar(seller.ctx, { vehicle: car, to: THIRD, abilities: ["telemetry:read"] })
    ).rejects.toMatchObject({ code: "car_not_controlled" });
    await expect(
      shareCar(buyer.ctx, { vehicle: car, to: THIRD, abilities: ["telemetry:read"] })
    ).resolves.toBeDefined();
  });

  it("sale erasable writes the marker", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);

    await sellCar(seller.ctx, car, acceptance, { erasable: true });

    expect(directory.logs.get(car)!.at(-1)).toMatchObject({
      type: "dimo_transfer",
      services: { dimo_prior_era: { type: "DimoPriorEraMode", endpoint: "erasable" } },
    });
    expect(erasOf(await directory.auditLog(car)).at(-1)!.openedBy).toBe("erasable_transfer");
    expect(await claimCar(buyer.ctx, car)).toMatchObject({ state: "active" });
  });

  it("the seller's choice must be a boolean: prior_era_invalid, nothing written", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    events.length = 0;
    for (const opts of [{}, { erasable: "true" }, { erasable: 1 }, undefined]) {
      await expect(
        sellCar(seller.ctx, car, acceptance, opts as unknown as { erasable: boolean })
      ).rejects.toMatchObject({
        name: "PolicyError",
        code: "prior_era_invalid",
      });
    }
    expect(events).toEqual([]);
    expect(directory.logs.get(car)).toHaveLength(1);
  });

  it.each([
    ["the head moved (409)", () => new HeadMovedError("directory head moved")],
    [
      "a stale effectiveAt (400)",
      () => new DirectoryRejectedError("effectiveAt must be within 5m0s of the directory clock", 400),
    ],
  ])("refused submit revokes the summary grant: %s", async (_, refusal) => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    events.length = 0;
    const err = refusal();
    directory.submit.mockRejectedValueOnce(err);

    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toBe(err);

    // The grant was made, then revoked; the car did not change hands.
    expect(DELEGATION_EVENTS(events)).toEqual(["create network.dimo.delegation", "delete network.dimo.delegation"]);
    expect(await listShares(seller.ctx)).toEqual([]);
    expect(directory.logs.get(car)).toHaveLength(1);
    expect(await listCars(seller.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
    expect(await listCars(buyer.ctx)).toEqual([{ did: car, finished: true, state: "incoming" }]);
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "not_yet" });

    // The same acceptance sells on the next try, with one fresh grant.
    const sale = await sellCar(seller.ctx, car, acceptance, { erasable: false });
    expect((await listShares(seller.ctx)).map((g) => g.uri)).toEqual([sale.summaryGrant]);
    expect(await claimCar(buyer.ctx, car)).toMatchObject({ state: "active" });
  });

  it("a submit whose outcome is unknown keeps the summary grant; a re-run reuses it", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    directory.state.failSubmit = 1; // a plain failure: neither a refusal nor known to have landed

    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toThrow("directory down");
    const kept = await listShares(seller.ctx);
    expect(kept).toHaveLength(1);
    expect(directory.logs.get(car)).toHaveLength(1);

    seller.orgHost.createRecord.mockClear();
    const sale = await sellCar(seller.ctx, car, acceptance, { erasable: false });
    expect(seller.orgHost.createRecord).not.toHaveBeenCalled();
    expect(sale.summaryGrant).toBe(kept[0]!.uri);
    expect(await listShares(seller.ctx)).toHaveLength(1);
    expect(await claimCar(buyer.ctx, car)).toMatchObject({ state: "active" });
  });

  it("a lost answer: the transfer applied, its response did not arrive; sellCar sees it at the head", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    const real = directory.submit.getMockImplementation()!;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      await real(did, op);
      throw new HeadMovedError("directory head moved"); // e.g. a retried request that found its own op
    });

    const sale = await sellCar(seller.ctx, car, acceptance, { erasable: false });
    expect(sale.era).toBe(1);
    expect((await listShares(seller.ctx)).map((g) => g.uri)).toEqual([sale.summaryGrant]);
    expect(directory.logs.get(car)!.filter((op) => op.type === "dimo_transfer")).toHaveLength(1);
  });

  it("sellCar resumes after a dropped submit: the sale landed, nothing is signed again", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    const realSubmit = directory.submit.getMockImplementation()!;
    const realAudit = directory.auditLog.getMockImplementation()!;
    let down = false;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      await realSubmit(did, op);
      down = true;
      throw new NetworkError("directory", new TypeError("connection reset"));
    });
    directory.auditLog.mockImplementation(async (did: string) => {
      if (down) throw new NetworkError("directory", new TypeError("connection reset"));
      return realAudit(did);
    });

    await expect(sellCar(seller.ctx, car, acceptance, { erasable: true })).rejects.toBeInstanceOf(NetworkError);
    expect(directory.logs.get(car)!.at(-1)!.type).toBe("dimo_transfer");
    const kept = await listShares(seller.ctx);
    expect(kept).toHaveLength(1); // the outcome was unknown: the grant stays

    down = false;
    directory.submit.mockClear();
    const signs = seller.keys.made[0]!.sign.mock.calls.length;
    expect(await sellCar(seller.ctx, car, acceptance, { erasable: true })).toEqual({
      car,
      era: 1,
      summaryGrant: kept[0]!.uri,
    });
    expect(directory.submit).not.toHaveBeenCalled();
    expect(seller.keys.made[0]!.sign.mock.calls.length).toBe(signs);
    expect(await listShares(seller.ctx)).toHaveLength(1);
  });

  it("buyer opening before the sale lists as incoming", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    await accepted(seller, buyer, car);
    directory.auditLog.mockClear();

    expect(await listCars(buyer.ctx)).toEqual([{ did: car, finished: true, state: "incoming" }]);
    expect(await listCars(seller.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
    // An opening for a later era than the final one reads incoming from /control alone.
    expect(directory.auditLog).not.toHaveBeenCalled();
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "not_yet" });
  });

  it("acceptance for another car or era is refused", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const { did: otherCar } = await addCar(seller.ctx);
    const acceptance = await accepted(seller, buyer, car);
    const key = buyer.keys.made[0]!;
    const signedFor = async (over: Partial<Parameters<typeof custodyAcceptanceText>[0]>) => ({
      ...acceptance,
      ...over,
      proof: await signCustodyAcceptance(key, {
        car,
        to: BUYER,
        era: 1,
        kind: "transfer",
        commitment: acceptance.commitment,
        ...over,
      }),
    });
    directory.submit.mockClear();
    seller.orgHost.createRecord.mockClear();

    const refused: [string, TransferAcceptance][] = [
      // Another car the seller also controls: the buyer's key accepted `car`, not it.
      ["another car", { ...acceptance, car: otherCar }],
      // Signed for an era the sale does not open (it opens era 1).
      ["era 2", await signedFor({ era: 2 })],
      ["era 0 (the current era)", await signedFor({ era: 0 })],
      // Era 1, but the key accepted a move, not a transfer.
      ["kind move", { ...acceptance, proof: await signCustodyAcceptance(key, { ...acceptance, kind: "move" }) }],
      // Another new controller, or another commitment, than the key accepted.
      ["another buyer", { ...acceptance, to: THIRD }],
      [
        "another commitment",
        { ...acceptance, commitment: controlCommitment({ controller: BUYER, era: 1, salt: "A".repeat(43) }) },
      ],
      ["another custody key", { ...acceptance, custodyKey: seller.keys.made[0]!.didKey }],
    ];
    for (const [what, a] of refused) {
      await expect(sellCar(seller.ctx, a.car, a, { erasable: false }), what).rejects.toMatchObject({
        name: "PolicyError",
        code: "custody_acceptance_invalid",
      });
    }
    expect(directory.submit).not.toHaveBeenCalled();
    expect(seller.orgHost.createRecord).not.toHaveBeenCalled();
    expect(directory.logs.get(car)).toHaveLength(1);
    expect(directory.logs.get(otherCar)).toHaveLength(1);

    // The genuine acceptance still sells.
    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).resolves.toMatchObject({ era: 1 });
  });

  it("the buyer sells on at once: the next transfer is strictly after the era start; each seller keeps its own grant", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    await sellCar(seller.ctx, car, await accepted(seller, buyer, car), { erasable: false });
    const third = account(THIRD, directory, events, 0x4000);

    const start = await startTransfer(buyer.ctx, car);
    expect(start).toEqual({ car, era: 1 });
    const acceptance = await acceptTransfer(third.ctx, start);
    expect(acceptance.era).toBe(2);
    const sale = await sellCar(buyer.ctx, car, acceptance, { erasable: false });

    expect(sale.era).toBe(2);
    // Era 1 started at 12:00:00Z on the same clock: the next one starts a second later.
    expect(directory.logs.get(car)!.at(-1)!.effectiveAt).toBe("2026-11-30T12:00:01Z");
    expect((await listShares(buyer.ctx)).map((g) => [g.to, g.abilities])).toEqual([[THIRD, ["summary:read"]]]);
    expect((await listShares(seller.ctx)).map((g) => g.to)).toEqual([BUYER]);
    expect(await claimCar(third.ctx, car)).toMatchObject({ state: "active" });
    expect(await listCars(buyer.ctx)).toEqual([{ did: car, finished: true, state: "sold" }]);
    expect(await listCars(seller.ctx)).toEqual([{ did: car, finished: true, state: "sold" }]);
  });

  it("acceptTransfer again before the sale keeps the buyer's opening; either acceptance sells", async () => {
    const { seller, buyer, car } = await sellerAndBuyer();
    const first = await accepted(seller, buyer, car);
    const opening = openingOf(buyer, car);
    buyer.orgHost.putRecord.mockClear();

    const second = await accepted(seller, buyer, car);
    expect(buyer.orgHost.putRecord).not.toHaveBeenCalled();
    expect(openingOf(buyer, car)).toEqual(opening);
    expect(second.commitment).toBe(first.commitment);
    expect(second.custodyKey).not.toBe(first.custodyKey); // a new key each time, as moveCar's retry

    await sellCar(seller.ctx, car, second, { erasable: false });
    expect(await claimCar(buyer.ctx, car)).toMatchObject({ state: "active" });
  });
});

describe("the sale refuses", () => {
  it("startTransfer: a car the person does not control, a deleted one, or no custody key", async () => {
    const { seller, buyer, car } = await sellerAndBuyer();
    await expect(startTransfer(seller.ctx, "did:web:car")).rejects.toBeInstanceOf(InvalidDidError);
    await expect(startTransfer(buyer.ctx, car)).rejects.toMatchObject({ code: "car_unknown" });

    const custody = seller.ctx.custody;
    seller.ctx.custody = account(PERSON, fakeDirectory([]), [], 0x5000).keys;
    await expect(startTransfer(seller.ctx, car)).rejects.toMatchObject({ code: "custody_key_missing" });
    seller.ctx.custody = custody;

    await sellCar(seller.ctx, car, await accepted(seller, buyer, car), { erasable: false });
    await expect(startTransfer(seller.ctx, car)).rejects.toMatchObject({ code: "car_not_controlled" });

    await deleteCar(buyer.ctx, { car, mode: "soft" });
    await expect(startTransfer(buyer.ctx, car)).rejects.toBeInstanceOf(DeactivatedError);
  });

  it("acceptTransfer: a stale code, a deleted car, or the person's own car; nothing written", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const start = await startTransfer(seller.ctx, car);

    // A code for an era that is not the current one.
    await expect(acceptTransfer(buyer.ctx, { car, era: 1 })).rejects.toMatchObject({
      name: "UsageError",
      code: "transfer_stale",
    });
    // The seller's own car: it would overwrite the opening that controls it.
    await expect(acceptTransfer(seller.ctx, start)).rejects.toMatchObject({
      name: "UsageError",
      code: "self_transfer",
    });
    expect(openingOf(seller, car)).toMatchObject({ controller: PERSON, era: 0 });
    // Not a did:dimo DID, or a malformed era: before any request.
    directory.auditLog.mockClear();
    await expect(acceptTransfer(buyer.ctx, { car: "did:web:car", era: 0 })).rejects.toBeInstanceOf(InvalidDidError);
    await expect(acceptTransfer(buyer.ctx, { car, era: -1 })).rejects.toMatchObject({ code: "transfer_code_invalid" });
    expect(directory.auditLog).not.toHaveBeenCalled();
    expect(buyer.keys.made).toEqual([]);
    expect(events).toEqual([]);

    await deleteCar(seller.ctx, { car, mode: "soft" });
    await expect(acceptTransfer(buyer.ctx, start)).rejects.toBeInstanceOf(DeactivatedError);
    expect(buyer.keys.made).toEqual([]);
    expect(buyer.orgHost.putRecord).not.toHaveBeenCalled();
  });

  it("sellCar: an acceptance naming another car the seller also controls is refused; nothing read, shared or signed", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const { did: otherCar } = await addCar(seller.ctx);
    const acceptance = await accepted(seller, buyer, car); // the buyer accepted `car`
    events.length = 0;
    directory.auditLog.mockClear();
    directory.submit.mockClear();
    seller.orgHost.createRecord.mockClear();
    const signs = seller.keys.made.map((k) => k.sign.mock.calls.length);

    await expect(sellCar(seller.ctx, otherCar, acceptance, { erasable: false })).rejects.toMatchObject({
      name: "UsageError",
      code: "transfer_car_mismatch",
    });

    expect(directory.auditLog).not.toHaveBeenCalled();
    expect(seller.orgHost.createRecord).not.toHaveBeenCalled();
    expect(directory.submit).not.toHaveBeenCalled();
    expect(seller.keys.made.map((k) => k.sign.mock.calls.length)).toEqual(signs);
    expect(events).toEqual([]);
    expect(await listShares(seller.ctx)).toEqual([]);
    expect(directory.logs.get(otherCar)).toHaveLength(1);
    expect(directory.logs.get(car)).toHaveLength(1);

    // The car the acceptance names sells; the other car is untouched.
    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).resolves.toMatchObject({ car, era: 1 });
    expect(directory.logs.get(otherCar)).toHaveLength(1);
    expect(await listCars(seller.ctx)).toEqual(
      expect.arrayContaining([
        { did: car, finished: true, state: "sold" },
        { did: otherCar, finished: true, state: "active" },
      ])
    );
  });

  it("sellCar: to the seller itself, or a car the seller no longer controls; nothing written", async () => {
    const { directory, seller, buyer, car, events } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    events.length = 0;

    await expect(sellCar(seller.ctx, car, { ...acceptance, to: PERSON }, { erasable: false })).rejects.toMatchObject({
      name: "UsageError",
      code: "self_transfer",
    });
    await expect(sellCar(seller.ctx, "did:web:car", acceptance, { erasable: false })).rejects.toBeInstanceOf(
      InvalidDidError
    );
    // The buyer (no opening of era 0) cannot sell it.
    await expect(sellCar(buyer.ctx, car, { ...acceptance, to: THIRD }, { erasable: false })).rejects.toMatchObject({
      code: "car_not_controlled",
    });
    expect(events).toEqual([]);

    // Sold to a third person first: the buyer's acceptance can no longer apply.
    const third = account(THIRD, directory, events, 0x4000);
    const other = await acceptTransfer(third.ctx, await startTransfer(seller.ctx, car));
    await sellCar(seller.ctx, car, other, { erasable: false });
    seller.orgHost.createRecord.mockClear();
    directory.submit.mockClear();
    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toMatchObject({
      code: "car_not_controlled",
    });
    expect(seller.orgHost.createRecord).not.toHaveBeenCalled();
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("claimCar: not_yet until the sale lands, then final when it never can", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ code: "car_unknown" });
    const acceptance = await accepted(seller, buyer, car);
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "not_yet" });

    // The seller sold to someone else: era 1 is another's, so this buyer's opening can never open it.
    const third = account(THIRD, directory, events, 0x4000);
    await sellCar(seller.ctx, car, await acceptTransfer(third.ctx, await startTransfer(seller.ctx, car)), {
      erasable: false,
    });
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "car_not_controlled" });
    expect(acceptance.era).toBe(1);

    // A car the seller deleted instead of selling.
    const next = await sellerAndBuyer();
    await accepted(next.seller, next.buyer, next.car);
    await deleteCar(next.seller.ctx, { car: next.car, mode: "soft" });
    await expect(claimCar(next.buyer.ctx, next.car)).rejects.toBeInstanceOf(DeactivatedError);
  });
});

describe("transfer codes", () => {
  const text = (code: string): unknown => JSON.parse(new TextDecoder().decode(base64urlnopad.decode(code)));
  const codeOf = (body: unknown): string => base64urlnopad.encode(utf8ToBytes(JSON.stringify(body)));

  it("a start code is base64url JSON with v:1, and round-trips", () => {
    const start = { car: VECTOR_CAR, era: 3 };
    const code = encodeTransferStart(start);
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(text(code)).toEqual({ v: 1, car: VECTOR_CAR, era: 3 });
    expect(decodeTransferStart(code)).toEqual(start);
  });

  it("an acceptance code is base64url JSON with v:1, and round-trips", async () => {
    const { seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await acceptTransfer(buyer.ctx, await startTransfer(seller.ctx, car));
    const code = encodeTransferAcceptance(acceptance);
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(text(code)).toEqual({ v: 1, ...acceptance });
    expect(decodeTransferAcceptance(code)).toEqual(acceptance);
    expect(code.length).toBeLessThan(600);
  });

  const start = { v: 1, car: VECTOR_CAR, era: 0 };
  it.each([
    ["empty", ""],
    ["not base64url", "abc+/="],
    ["not JSON", base64urlnopad.encode(utf8ToBytes("car"))],
    ["not an object", codeOf([start])],
    ["another version", codeOf({ ...start, v: 2 })],
    ["no version", codeOf({ car: VECTOR_CAR, era: 0 })],
    ["an extra field", codeOf({ ...start, to: BUYER })],
    ["a car that is not a did:dimo DID", codeOf({ ...start, car: "did:web:car" })],
    ["a negative era", codeOf({ ...start, era: -1 })],
    ["a fractional era", codeOf({ ...start, era: 0.5 })],
    ["an era as a string", codeOf({ ...start, era: "0" })],
    ["too long", "A".repeat(4096)],
  ])("decodeTransferStart refuses %s", (_, code) => {
    expect(() => decodeTransferStart(code)).toThrow(expect.objectContaining({ code: "transfer_code_invalid" }));
  });

  it("decodeTransferAcceptance refuses a start code, and malformed fields", async () => {
    const { seller, buyer, car } = await sellerAndBuyer();
    const startCode = encodeTransferStart(await startTransfer(seller.ctx, car));
    const acceptance = { v: 1, ...(await acceptTransfer(buyer.ctx, decodeTransferStart(startCode))) };
    const bad = [
      startCode,
      codeOf({ ...acceptance, v: 2 }),
      codeOf({ ...acceptance, extra: 1 }),
      codeOf({ ...acceptance, to: "did:web:buyer" }),
      codeOf({ ...acceptance, era: 0 }), // an acceptance opens the next era: never 0
      codeOf({ ...acceptance, custodyKey: "did:key:zNotAKey" }),
      codeOf({ ...acceptance, commitment: "sha256:short" }),
      codeOf({ ...acceptance, proof: "" }),
      codeOf({ ...acceptance, proof: "a+b" }),
    ];
    for (const code of bad) {
      expect(() => decodeTransferAcceptance(code), code).toThrow(
        expect.objectContaining({ code: "transfer_code_invalid" })
      );
    }
    expect(() => decodeTransferStart(codeOf(acceptance))).toThrow(
      expect.objectContaining({ code: "transfer_code_invalid" })
    );
  });
});
