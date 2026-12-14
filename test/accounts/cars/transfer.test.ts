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
  revokeShare,
  SALE_SUMMARY_PURPOSE,
  sellCar,
  shareCar,
  startTransfer,
  SummaryGrantNotRevokedError,
  type TransferAcceptance,
  VEHICLE_CONTROL,
} from "../../../src/accounts/cars/index.js";
import {
  buildCarMove,
  buildCarTombstone,
  computeCid,
  controlCommitment,
  type ControlOpening,
  custodyAcceptanceText,
  encodeSigningPayload,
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
import { k1Signer, vector } from "../helpers.js";
import {
  account,
  BUYER,
  type Events,
  fakeDirectory,
  freshPersonLog,
  GRANTEE,
  NOW,
  PERSON,
  VECTOR_CAR,
} from "./fakes.js";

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
type Directory = Awaited<ReturnType<typeof sellerAndBuyer>>["directory"];

/** Steps 1 and 2 as two devices run them: each side reads the other's code. */
async function accepted(seller: Party, buyer: Party, car: string): Promise<TransferAcceptance> {
  const start = decodeTransferStart(encodeTransferStart(await startTransfer(seller.ctx, car)));
  return decodeTransferAcceptance(encodeTransferAcceptance(await acceptTransfer(buyer.ctx, start)));
}

const openingOf = (p: Party, car: string) => p.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;

/**
 * The first sellCar submits and its sale lands, but the answer and the next read are lost
 * (NetworkError, grant kept). Returns the log from before the sale, as a lagging mirror serves it.
 */
async function landedUnseen(
  s: Awaited<ReturnType<typeof sellerAndBuyer>>,
  acceptance: TransferAcceptance,
  erasable = false
) {
  const realSubmit = s.directory.submit.getMockImplementation()!;
  const realAudit = s.directory.auditLog.getMockImplementation()!;
  const stale = await realAudit(s.car);
  let down = false;
  s.directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
    await realSubmit(did, op);
    down = true;
    throw new NetworkError("directory", new TypeError("connection reset"));
  });
  s.directory.auditLog.mockImplementation(async (did: string) => {
    if (down) throw new NetworkError("directory", new TypeError("connection reset"));
    return realAudit(did);
  });
  await expect(sellCar(s.seller.ctx, s.car, acceptance, { erasable })).rejects.toBeInstanceOf(NetworkError);
  down = false;
  return stale;
}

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
      priorEra: "protected",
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

    expect(await sellCar(seller.ctx, car, acceptance, { erasable: true })).toMatchObject({ priorEra: "erasable" });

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
    [
      "a stale effectiveAt (400, after prev: the directory's clock is 10 minutes ahead)",
      (d: Directory) => {
        d.state.now = () => new Date(NOW.getTime() + 10 * 60_000);
      },
    ],
    [
      "a signature it refuses (400, after prev)",
      (d: Directory) => {
        d.submit.mockRejectedValueOnce(
          new DirectoryRejectedError("invalid signature: no rotation key verifies it", 400)
        );
      },
    ],
    [
      "a full log (422, after prev and the signature)",
      (d: Directory) => {
        d.submit.mockRejectedValueOnce(
          new DirectoryRejectedError("operation log is full: a DID holds at most 100 operations", 422)
        );
      },
    ],
  ])("refused submit revokes the summary grant: %s", async (_, refuse) => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    events.length = 0;
    refuse(directory);

    const err = await sellCar(seller.ctx, car, acceptance, { erasable: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DirectoryRejectedError);

    // The grant was made, then revoked; the car did not change hands.
    expect(DELEGATION_EVENTS(events)).toEqual(["create network.dimo.delegation", "delete network.dimo.delegation"]);
    expect(await listShares(seller.ctx)).toEqual([]);
    expect(directory.logs.get(car)).toHaveLength(1);
    expect(await listCars(seller.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
    expect(await listCars(buyer.ctx)).toEqual([{ did: car, finished: true, state: "incoming" }]);
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "not_yet" });

    // The same acceptance sells on the next try, with one fresh grant.
    directory.state.now = () => NOW;
    const sale = await sellCar(seller.ctx, car, acceptance, { erasable: false });
    expect((await listShares(seller.ctx)).map((g) => g.uri)).toEqual([sale.summaryGrant]);
    expect(await claimCar(buyer.ctx, car)).toMatchObject({ state: "active" });
  });

  it.each([
    ["a proxy's timeout (408)", new DirectoryRejectedError("directory returned HTTP 408", 408)],
    ["a client closed request (499)", new DirectoryRejectedError("directory returned HTTP 499", 499)],
    ["an auth refusal at the edge (403)", new DirectoryRejectedError("directory returned HTTP 403", 403)],
    ["a 400 without the directory's body", new DirectoryRejectedError("directory returned HTTP 400", 400)],
    [
      "a 400 the directory answers before prev (the operation's form)",
      new DirectoryRejectedError("invalid update operation: effectiveAt is not RFC 3339", 400),
    ],
  ])("a refusal that does not prove the sale missed keeps the summary grant: %s", async (_, refusal) => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    directory.submit.mockRejectedValueOnce(refusal);

    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toBe(refusal);
    const kept = await listShares(seller.ctx);
    expect(kept).toHaveLength(1);

    // A retry reuses it.
    expect((await sellCar(seller.ctx, car, acceptance, { erasable: false })).summaryGrant).toBe(kept[0]!.uri);
  });

  it("the deactivated 400 (checked before prev) on a lagging read never revokes a landed sale's grant", async () => {
    // The sale landed unseen, then the buyer deleted the car. The seller's retry reads a lagging
    // log twice: its transfer gets the deactivated 400, which says nothing about prev.
    const s = await sellerAndBuyer();
    const acceptance = await accepted(s.seller, s.buyer, s.car);
    const stale = await landedUnseen(s, acceptance);
    const kept = await listShares(s.seller.ctx);
    await deleteCar(s.buyer.ctx, { car: s.car, mode: "soft" });
    s.seller.ctx.now = () => new Date(NOW.getTime() + 5000);
    s.directory.auditLog.mockImplementationOnce(async () => stale).mockImplementationOnce(async () => stale);

    const err = await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DirectoryRejectedError);
    expect((err as Error).message).toBe("invalid transition: DID has been deactivated");
    expect(await listShares(s.seller.ctx)).toEqual(kept);

    // Once the reads catch up, the sale is there, with its grant.
    expect(await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).toEqual({
      car: s.car,
      era: 1,
      summaryGrant: kept[0]!.uri,
      priorEra: "protected",
    });
  });

  it("the deactivated 400 whose re-read ends in the tombstone revokes: that log is final and shows no sale", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    // The seller's other device deletes the car between the grant and the submit.
    const key = seller.keys.made[0]!;
    const realSubmit = directory.submit.getMockImplementation()!;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      const t = buildCarTombstone(op.prev!, NOW, "soft");
      await realSubmit(did, { ...t, sig: await key.sign(encodeSigningPayload(t)) });
      return realSubmit(did, op);
    });
    events.length = 0;

    const err = await sellCar(seller.ctx, car, acceptance, { erasable: false }).catch((e: unknown) => e);
    expect((err as Error).message).toBe("invalid transition: DID has been deactivated");
    expect(DELEGATION_EVENTS(events)).toEqual(["create network.dimo.delegation", "delete network.dimo.delegation"]);
    expect(await listShares(seller.ctx)).toEqual([]);
  });

  it("refused submit revokes the summary grant: the head moved (409) past the head the transfer was signed against", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    // Between the grant and the submit, another device of the seller's moves the car on.
    const genesis = directory.logs.get(car)![0]!;
    const unsignedMove = buildCarMove({
      did: car,
      head: genesis,
      prev: computeCid(genesis),
      rotationKeys: [k1Signer("ab".repeat(32)).didKey],
      controlCommitment: controlCommitment({ controller: THIRD, era: 0, salt: "A".repeat(43) }),
      effectiveAt: "2026-11-30T12:00:00Z",
      log: [genesis],
    });
    const move = { ...unsignedMove, sig: await seller.keys.made[0]!.sign(encodeSigningPayload(unsignedMove)) };
    const realSubmit = directory.submit.getMockImplementation()!;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      await realSubmit(did, move);
      return realSubmit(did, op);
    });
    events.length = 0;

    const err = await sellCar(seller.ctx, car, acceptance, { erasable: false }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HeadMovedError);
    expect(DELEGATION_EVENTS(events)).toEqual(["create network.dimo.delegation", "delete network.dimo.delegation"]);
    expect(await listShares(seller.ctx)).toEqual([]);
    expect(directory.logs.get(car)!.map((op) => op.type)).toEqual(["plc_operation", "dimo_move"]);
    // A move keeps era 0, so the buyer's opening of era 1 still waits.
    await expect(claimCar(buyer.ctx, car)).rejects.toMatchObject({ code: "not_yet" });
  });

  it("a retry whose first log read lags keeps the landed sale's grant: the 409's re-read shows the sale", async () => {
    // The review's reproduction: the retry signed a second transfer against the stale head, the
    // directory answered 409, and the landed sale's grant was revoked for good.
    const s = await sellerAndBuyer();
    const acceptance = await accepted(s.seller, s.buyer, s.car);
    const stale = await landedUnseen(s, acceptance);
    const kept = await listShares(s.seller.ctx);
    expect(kept).toHaveLength(1);

    // Retry 5 s later; its first log read is served by a lagging mirror.
    s.seller.ctx.now = () => new Date(NOW.getTime() + 5000);
    s.directory.auditLog.mockImplementationOnce(async () => stale);
    expect(await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).toEqual({
      car: s.car,
      era: 1,
      summaryGrant: kept[0]!.uri,
      priorEra: "protected",
    });
    expect((await listShares(s.seller.ctx)).map((g) => g.uri)).toEqual([kept[0]!.uri]);
    expect(s.directory.logs.get(s.car)!.filter((op) => op.type === "dimo_transfer")).toHaveLength(1);
    expect(await claimCar(s.buyer.ctx, s.car)).toMatchObject({ state: "active" });
  });

  it("a 409 whose re-read still ends at the head the transfer was signed against is a lagging read: the grant stays", async () => {
    const s = await sellerAndBuyer();
    const acceptance = await accepted(s.seller, s.buyer, s.car);
    const stale = await landedUnseen(s, acceptance);
    const kept = await listShares(s.seller.ctx);

    // Both reads of the retry lag: the outcome is unknown, so nothing is revoked.
    s.seller.ctx.now = () => new Date(NOW.getTime() + 5000);
    s.directory.auditLog.mockImplementationOnce(async () => stale).mockImplementationOnce(async () => stale);
    await expect(sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).rejects.toBeInstanceOf(HeadMovedError);
    expect(await listShares(s.seller.ctx)).toEqual(kept);

    // Once the reads catch up, a retry returns the sale with its grant.
    expect(await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).toEqual({
      car: s.car,
      era: 1,
      summaryGrant: kept[0]!.uri,
      priorEra: "protected",
    });
    expect(await claimCar(s.buyer.ctx, s.car)).toMatchObject({ state: "active" });
  });

  it("a re-run with the other choice returns the choice that landed (priorEra), never the one it asked for", async () => {
    // The review's reproduction: "Yes" landed but its answer was lost; the seller went back and chose "No".
    const s = await sellerAndBuyer();
    const acceptance = await accepted(s.seller, s.buyer, s.car);
    await landedUnseen(s, acceptance, true);
    const kept = await listShares(s.seller.ctx);
    s.directory.submit.mockClear();

    expect(await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).toEqual({
      car: s.car,
      era: 1,
      summaryGrant: kept[0]!.uri,
      priorEra: "erasable",
    });
    expect(s.directory.submit).not.toHaveBeenCalled();
    expect(s.directory.logs.get(s.car)!.at(-1)!.services).toEqual({
      dimo_prior_era: { type: "DimoPriorEraMode", endpoint: "erasable" },
    });
  });

  it("the same after a lagging first read: the 409's re-read finds the landed sale and reports its choice", async () => {
    const s = await sellerAndBuyer();
    const acceptance = await accepted(s.seller, s.buyer, s.car);
    const stale = await landedUnseen(s, acceptance, true);
    s.seller.ctx.now = () => new Date(NOW.getTime() + 5000);
    s.directory.auditLog.mockImplementationOnce(async () => stale);

    expect(await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).toMatchObject({
      era: 1,
      priorEra: "erasable",
    });
    expect(s.directory.logs.get(s.car)!.filter((op) => op.type === "dimo_transfer")).toHaveLength(1);
  });

  it("a second acceptance from the same buyer (same opening, a new custody key) is the landed sale", async () => {
    const s = await sellerAndBuyer();
    const first = await accepted(s.seller, s.buyer, s.car);
    const second = await accepted(s.seller, s.buyer, s.car);
    expect(second.custodyKey).not.toBe(first.custodyKey);
    const sale = await sellCar(s.seller.ctx, s.car, first, { erasable: false });
    s.directory.submit.mockClear();

    // A fresh read: the seller holding the second code is told the sale is done.
    expect(await sellCar(s.seller.ctx, s.car, second, { erasable: false })).toEqual(sale);
    expect(s.directory.submit).not.toHaveBeenCalled();
    expect((await listShares(s.seller.ctx)).map((g) => g.uri)).toEqual([sale.summaryGrant]);
  });

  it("a second acceptance after a lagging read: the 409 never revokes the landed sale's grant", async () => {
    const s = await sellerAndBuyer();
    const first = await accepted(s.seller, s.buyer, s.car);
    const second = await accepted(s.seller, s.buyer, s.car);
    const stale = await landedUnseen(s, first);
    const kept = await listShares(s.seller.ctx);
    s.seller.ctx.now = () => new Date(NOW.getTime() + 5000);
    s.directory.auditLog.mockImplementationOnce(async () => stale);

    expect(await sellCar(s.seller.ctx, s.car, second, { erasable: false })).toEqual({
      car: s.car,
      era: 1,
      summaryGrant: kept[0]!.uri,
      priorEra: "protected",
    });
    expect(await listShares(s.seller.ctx)).toEqual(kept);
  });

  it("a landed sale whose summary grant is gone returns the sale with summaryGrant null", async () => {
    const { seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    const sale = await sellCar(seller.ctx, car, acceptance, { erasable: false });
    await revokeShare(seller.ctx, sale.summaryGrant!);

    expect(await sellCar(seller.ctx, car, acceptance, { erasable: false })).toEqual({
      car,
      era: 1,
      summaryGrant: null,
      priorEra: "protected",
    });
  });

  it("effectiveAt is read after the grant: a clock that moves on during a slow grant does not leave it stale", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    const realCreate = seller.orgHost.createRecord.getMockImplementation()!;
    seller.orgHost.createRecord.mockImplementationOnce(async (org: string, c: string, body: unknown) => {
      // A sign-in prompt for the grant took 10 minutes, on the device and on the directory.
      seller.ctx.now = () => new Date(NOW.getTime() + 10 * 60_000);
      directory.state.now = seller.ctx.now;
      return realCreate(org, c, body);
    });

    // An effectiveAt read before the grant (12:00) would be out of the directory's 5-minute window.
    await sellCar(seller.ctx, car, acceptance, { erasable: false });

    expect(directory.logs.get(car)!.at(-1)!.effectiveAt).toBe("2026-11-30T12:10:00Z");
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
      priorEra: "erasable",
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

  it("sellCar: a buyer the directory does not know, or holds deactivated, is buyer_unavailable; nothing granted or signed", async () => {
    const { directory, events, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    events.length = 0;
    const signs = seller.keys.made[0]!.sign.mock.calls.length;

    // The buyer accepted, then deleted their account: the directory answers 410.
    directory.resolve.mockRejectedValueOnce(new DeactivatedError(BUYER));
    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toMatchObject({
      name: "UsageError",
      code: "buyer_unavailable",
    });
    // A DID the directory does not hold (404).
    directory.people.delete(BUYER);
    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toMatchObject({
      name: "UsageError",
      code: "buyer_unavailable",
    });
    expect(directory.resolve).toHaveBeenCalledWith(BUYER);
    expect(events).toEqual([]);
    expect(seller.keys.made[0]!.sign.mock.calls.length).toBe(signs);
    expect(directory.logs.get(car)).toHaveLength(1);

    // Another failure of the read is not a refusal: it propagates as it is.
    directory.resolve.mockRejectedValueOnce(new NetworkError("directory", new TypeError("reset")));
    await expect(sellCar(seller.ctx, car, acceptance, { erasable: false })).rejects.toBeInstanceOf(NetworkError);
    expect(events).toEqual([]);
  });

  it("sellCar: a sale that landed is returned even when the buyer is gone since", async () => {
    const s = await sellerAndBuyer();
    const acceptance = await accepted(s.seller, s.buyer, s.car);
    await landedUnseen(s, acceptance);
    s.directory.people.delete(BUYER);
    expect(await sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).toMatchObject({ era: 1 });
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

describe("leftover summary grants (sale attempts that did not land)", () => {
  /** The seller's sale-summary grant to `buyer` left by an attempt whose outcome was unknown. */
  async function leftover(s: Awaited<ReturnType<typeof sellerAndBuyer>>, buyer: Party) {
    const acceptance = await acceptTransfer(buyer.ctx, handMadeStart(s));
    s.directory.state.failSubmit = 1;
    await expect(sellCar(s.seller.ctx, s.car, acceptance, { erasable: false })).rejects.toThrow("directory down");
    return acceptance;
  }
  /** The era-0 start code made by hand: startTransfer would sweep the leftover itself (tested on its own). */
  const handMadeStart = (s: Awaited<ReturnType<typeof sellerAndBuyer>>) => ({ car: s.car, era: 0 });
  const summaryGrantees = async (p: Party) =>
    (await listShares(p.ctx)).filter((g) => g.purpose === SALE_SUMMARY_PURPOSE).map((g) => g.to);

  it("a leftover sale-summary grant to buyer X is revoked when the seller sells to buyer Y", async () => {
    const s = await sellerAndBuyer();
    await leftover(s, s.buyer); // X = BUYER
    expect(await summaryGrantees(s.seller)).toEqual([BUYER]);
    const y = account(THIRD, s.directory, s.events, 0x4000);
    const toY = await acceptTransfer(y.ctx, handMadeStart(s));
    s.events.length = 0;

    const sale = await sellCar(s.seller.ctx, s.car, toY, { erasable: false });

    // X's leftover is revoked before Y's grant is made, and both before the transfer.
    expect(s.events.filter((e) => e.endsWith("delegation") || e === "submit car")).toEqual([
      "delete network.dimo.delegation",
      "create network.dimo.delegation",
      "submit car",
    ]);
    expect((await listShares(s.seller.ctx)).map((g) => [g.to, g.uri])).toEqual([[THIRD, sale.summaryGrant]]);
    expect(await claimCar(y.ctx, s.car)).toMatchObject({ state: "active" });
  });

  it("startTransfer revokes leftovers, and nothing else", async () => {
    const s = await sellerAndBuyer();
    await leftover(s, s.buyer);
    // A second leftover, to another buyer, as a sweep that failed leaves it (sellCar to that buyer
    // would have revoked the first).
    await shareCar(s.seller.ctx, {
      vehicle: s.car,
      to: THIRD,
      abilities: ["summary:read"],
      purpose: SALE_SUMMARY_PURPOSE,
    });
    // Grants the sweep must keep: an app's grant of the car, and a sale-summary grant of another car.
    const { did: otherCar } = await addCar(s.seller.ctx);
    await shareCar(s.seller.ctx, { vehicle: s.car, to: GRANTEE, abilities: ["telemetry:read"] });
    await shareCar(s.seller.ctx, {
      vehicle: otherCar,
      to: BUYER,
      abilities: ["summary:read"],
      purpose: SALE_SUMMARY_PURPOSE,
    });
    expect(await summaryGrantees(s.seller)).toEqual([BUYER, THIRD, BUYER]);

    expect(await startTransfer(s.seller.ctx, s.car)).toEqual({ car: s.car, era: 0 });

    expect((await listShares(s.seller.ctx)).map((g) => [g.vehicle, g.to, g.purpose])).toEqual([
      [s.car, GRANTEE, "login"],
      [otherCar, BUYER, SALE_SUMMARY_PURPOSE],
    ]);
  });

  it("a failed revoke propagates: from sellCar before any grant or signature, and from startTransfer", async () => {
    const s = await sellerAndBuyer();
    await leftover(s, s.buyer);
    const y = account(THIRD, s.directory, s.events, 0x4000);
    const toY = await acceptTransfer(y.ctx, handMadeStart(s));
    s.seller.orgHost.createRecord.mockClear();
    s.directory.submit.mockClear();
    const signs = s.seller.keys.made[0]!.sign.mock.calls.length;

    s.seller.orgHost.deleteRecord.mockRejectedValueOnce(new Error("org host down"));
    await expect(sellCar(s.seller.ctx, s.car, toY, { erasable: false })).rejects.toThrow("org host down");
    expect(s.seller.orgHost.createRecord).not.toHaveBeenCalled();
    expect(s.directory.submit).not.toHaveBeenCalled();
    expect(s.seller.keys.made[0]!.sign.mock.calls.length).toBe(signs);
    expect(await summaryGrantees(s.seller)).toEqual([BUYER]);

    s.seller.orgHost.deleteRecord.mockRejectedValueOnce(new Error("org host down"));
    await expect(startTransfer(s.seller.ctx, s.car)).rejects.toThrow("org host down");
    expect(await summaryGrantees(s.seller)).toEqual([BUYER]);

    // Once the host answers, the sale goes through and the leftover is gone.
    await sellCar(s.seller.ctx, s.car, toY, { erasable: false });
    expect(await summaryGrantees(s.seller)).toEqual([THIRD]);
  });

  it("a refused submit whose grant cannot be revoked says so: SummaryGrantNotRevokedError, the refusal its cause", async () => {
    const { directory, seller, buyer, car } = await sellerAndBuyer();
    const acceptance = await accepted(seller, buyer, car);
    const refusal = new DirectoryRejectedError(
      "invalid transition: effectiveAt must be within 5m0s of the directory clock",
      400
    );
    const revokeFailure = new Error("org host down");
    directory.submit.mockRejectedValueOnce(refusal);
    seller.orgHost.deleteRecord.mockRejectedValueOnce(revokeFailure);

    const err = await sellCar(seller.ctx, car, acceptance, { erasable: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SummaryGrantNotRevokedError);
    const e = err as SummaryGrantNotRevokedError;
    expect(e).toMatchObject({ name: "SummaryGrantNotRevokedError", code: "summary_grant_not_revoked" });
    expect(e.cause).toBe(refusal);
    expect(e.revokeError).toBe(revokeFailure);
    expect(e.message).toMatch(/effectiveAt must be within 5m0s.*not revoked.*org host down/);
    expect(await listShares(seller.ctx)).toEqual([expect.objectContaining({ uri: e.summaryGrant, to: BUYER })]);
  });

  it("a landed earlier sale's grant is not a leftover: the seller who bought the car back keeps it", async () => {
    const s = await sellerAndBuyer();
    const first = await sellCar(s.seller.ctx, s.car, await accepted(s.seller, s.buyer, s.car), { erasable: false });
    // The buyer sells it back to the seller an hour later.
    const later = new Date(NOW.getTime() + 3_600_000);
    s.seller.ctx.now = () => later;
    s.buyer.ctx.now = () => later;
    s.directory.state.now = () => later;
    const back = await acceptTransfer(s.seller.ctx, await startTransfer(s.buyer.ctx, s.car));
    await sellCar(s.buyer.ctx, s.car, back, { erasable: false });
    expect(await claimCar(s.seller.ctx, s.car)).toMatchObject({ state: "active" });

    // The seller sells again, to a third person: the grant of the first sale stays.
    const third = account(THIRD, s.directory, s.events, 0x4000);
    const start = await startTransfer(s.seller.ctx, s.car);
    expect(start.era).toBe(2);
    await sellCar(s.seller.ctx, s.car, await acceptTransfer(third.ctx, start), { erasable: false });
    expect((await listShares(s.seller.ctx)).map((g) => g.to)).toEqual([BUYER, THIRD]);
    expect((await listShares(s.seller.ctx))[0]!.uri).toBe(first.summaryGrant);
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
