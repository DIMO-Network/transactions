import { describe, expect, it } from "vitest";

import { carState } from "../../../src/accounts/cars/cars.js";
import { addCar, finishCar, listCars, VEHICLE_CONTROL } from "../../../src/accounts/cars/index.js";
import { buildCarGenesis, controlCommitment, deriveDid } from "../../../src/accounts/core/index.js";
import type { ControlState } from "../../../src/accounts/directory/client.js";
import { DirectoryRejectedError, DirectoryUnavailableError } from "../../../src/accounts/errors.js";
import type { CarCustody } from "../../../src/accounts/signers/turnkey-custody.js";
import {
  controlCase,
  k1Signer,
  vector,
  VECTOR_CAR_MOVE_SALT,
  VECTOR_CAR_REVOKE_SINCE_SALT,
  VECTOR_CAR_SALT,
  VECTOR_CAR_TRANSFER_SALT,
} from "../helpers.js";
import { BUYER, fakeCustody, makeCtx, PERSON, VECTOR_CAR, vectorCarCtx } from "./fakes.js";

const ERA0 = { controller: PERSON, era: 0, salt: VECTOR_CAR_SALT };
const BUYER_ERA1 = { controller: BUYER, era: 1, salt: VECTOR_CAR_TRANSFER_SALT };
const ERA1_AFTER_REVOKE = { controller: PERSON, era: 1, salt: VECTOR_CAR_REVOKE_SINCE_SALT };
const DELETED_AT = new Date("2026-12-08T12:00:00Z");
/** The account car-move moved the car to, and its openings: of era 0 (car-move), of era 1 (car-transfer-move). */
const MOVED_TO = vector("genesis-wallet-k1-signing-alias").did;
const MOVED_ERA0 = { controller: MOVED_TO, era: 0, salt: VECTOR_CAR_MOVE_SALT };
const MOVED_ERA1 = { controller: MOVED_TO, era: 1, salt: VECTOR_CAR_MOVE_SALT };

describe("listCars: each car's state, from /control and the person's opening", () => {
  it.each([
    ["a live car the person controls", ["car-genesis-k1-custody"], PERSON, ERA0, { state: "active" }],
    [
      "their soft delete",
      ["car-genesis-k1-custody", "car-tombstone-soft"],
      PERSON,
      ERA0,
      { state: "deleted-soft", deletedAt: DELETED_AT },
    ],
    [
      "a tombstone with no marker reads as soft",
      ["car-genesis-k1-custody", "car-tombstone-plain"],
      PERSON,
      ERA0,
      { state: "deleted-soft", deletedAt: DELETED_AT },
    ],
    [
      "their hard delete of the genesis era (no hardDeletedFrom)",
      ["car-genesis-k1-custody", "car-tombstone-hard"],
      PERSON,
      ERA0,
      { state: "deleted-hard", deletedAt: DELETED_AT },
    ],
    ["a car they sold", ["car-genesis-k1-custody", "car-transfer"], PERSON, ERA0, { state: "sold" }],
    [
      "a car they sold, which the buyer then hard-deleted",
      ["car-genesis-k1-custody", "car-transfer", "car-transfer-tombstone-hard"],
      PERSON,
      ERA0,
      { state: "sold" },
    ],
    [
      "the buyer: the car they bought",
      ["car-genesis-k1-custody", "car-transfer"],
      BUYER,
      BUYER_ERA1,
      { state: "active" },
    ],
    [
      "the buyer's hard delete",
      ["car-genesis-k1-custody", "car-transfer", "car-transfer-tombstone-hard"],
      BUYER,
      BUYER_ERA1,
      { state: "deleted-hard", deletedAt: DELETED_AT },
    ],
    [
      "after their revoke_since, with the new era's opening",
      ["car-genesis-k1-custody", "car-revoke-since"],
      PERSON,
      ERA1_AFTER_REVOKE,
      { state: "active" },
    ],
    [
      "after their revoke_since, with only the old opening (it opens a closed era)",
      ["car-genesis-k1-custody", "car-revoke-since"],
      PERSON,
      ERA0,
      { state: "sold" },
    ],
    [
      "their hard delete after a revoke_since",
      ["car-genesis-k1-custody", "car-revoke-since", "car-revoke-since-tombstone-hard"],
      PERSON,
      ERA1_AFTER_REVOKE,
      { state: "deleted-hard", deletedAt: DELETED_AT },
    ],
    [
      "a car they moved to their other account",
      ["car-genesis-k1-custody", "car-move"],
      PERSON,
      ERA0,
      { state: "moved" },
    ],
    [
      "their other account: the car moved to it",
      ["car-genesis-k1-custody", "car-move"],
      MOVED_TO,
      MOVED_ERA0,
      { state: "active" },
    ],
    [
      "a car they moved, which the other account then hard-deleted: still moved",
      ["car-genesis-k1-custody", "car-move", "car-move-tombstone-hard"],
      PERSON,
      ERA0,
      { state: "moved" },
    ],
    [
      "the buyer moved the car on: their old opening of era 1 is moved",
      ["car-genesis-k1-custody", "car-transfer", "car-transfer-move"],
      BUYER,
      BUYER_ERA1,
      { state: "moved" },
    ],
    [
      "the buyer moved the car on: the seller's era 0 is still sold",
      ["car-genesis-k1-custody", "car-transfer", "car-transfer-move"],
      PERSON,
      ERA0,
      { state: "sold" },
    ],
    [
      "the buyer's other account, after the move",
      ["car-genesis-k1-custody", "car-transfer", "car-transfer-move"],
      MOVED_TO,
      MOVED_ERA1,
      { state: "active" },
    ],
    [
      "a buyer's opening written before the sale lands: incoming, never sold",
      ["car-genesis-k1-custody"],
      BUYER,
      BUYER_ERA1,
      { state: "incoming" },
    ],
    [
      "an opening of the final era a move to them wrote, before the move lands: incoming, never moved",
      ["car-genesis-k1-custody"],
      MOVED_TO,
      MOVED_ERA0,
      { state: "incoming" },
    ],
    [
      "the buyer's other account, before its move lands: incoming",
      ["car-genesis-k1-custody", "car-transfer"],
      MOVED_TO,
      MOVED_ERA1,
      { state: "incoming" },
    ],
  ] as const)("%s", async (_name, ops, person, opening, want) => {
    const { ctx } = await vectorCarCtx({ ops: [...ops], person, openings: [opening] });
    expect(await listCars(ctx)).toEqual([{ did: VECTOR_CAR, finished: true, ...want }]);
  });

  it("an opening that is not the person's reads as sold, never active", async () => {
    const { ctx } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [{ ...ERA0, controller: BUYER }] });
    expect((await listCars(ctx))[0]!.state).toBe("sold");
  });

  it("reads a car's audit log only to tell moved from incoming", async () => {
    const live = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    await listCars(live.ctx);
    const sold = await vectorCarCtx({ ops: ["car-genesis-k1-custody", "car-transfer"], openings: [ERA0] });
    await listCars(sold.ctx);
    expect(live.directory.auditLog).not.toHaveBeenCalled();
    expect(sold.directory.auditLog).not.toHaveBeenCalled();
    const moved = await vectorCarCtx({ ops: ["car-genesis-k1-custody", "car-move"], openings: [ERA0] });
    expect((await listCars(moved.ctx))[0]!.state).toBe("moved");
    expect(moved.directory.auditLog).toHaveBeenCalledTimes(1);
  });

  it("a moved car whose audit log the directory will not serve (5xx) still lists, as moved", async () => {
    const moved = await vectorCarCtx({ ops: ["car-genesis-k1-custody", "car-move"], openings: [ERA0] });
    const live = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    moved.directory.auditLog.mockRejectedValue(new DirectoryUnavailableError("directory answered 503", 503));
    expect(await listCars(moved.ctx)).toEqual([{ did: VECTOR_CAR, finished: true, state: "moved" }]);
    expect(moved.directory.auditLog).toHaveBeenCalledTimes(1);
    expect(await listCars(live.ctx)).toEqual([{ did: VECTOR_CAR, finished: true, state: "active" }]);
  });

  it("an opening whose DID the directory does not know is unfinished", async () => {
    const { ctx } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"] });
    await ctx.orgHost.putRecord(PERSON, VEHICLE_CONTROL, "did:dimo:dddddddddddddddddddddddd", ERA0);
    expect(await listCars(ctx)).toEqual([
      { did: "did:dimo:dddddddddddddddddddddddd", finished: false, state: "unfinished" },
    ]);
  });

  // The control-state vectors as /control serves them, read by carState.
  const served = (name: string): ControlState =>
    ({ deactivated: false, hardDeleted: false, ...controlCase(name).state }) as ControlState;
  it("genesis-hard: deleted-hard keyed off hardDeleted, though hardDeletedFrom is absent (from genesis)", () => {
    const state = served("genesis-hard");
    expect(state.hardDeletedFrom).toBeUndefined();
    expect(carState(state, ERA0)).toEqual({ finished: true, state: "deleted-hard", deletedAt: DELETED_AT });
  });
  it("genesis-transfer-hard: the seller's car is sold, the buyer's is deleted-hard", () => {
    expect(carState(served("genesis-transfer-hard"), ERA0)).toEqual({ finished: true, state: "sold" });
    expect(carState(served("genesis-transfer-hard"), BUYER_ERA1).state).toBe("deleted-hard");
  });
  it("genesis-revokesince-hard: the new era's opening is deleted-hard; the old one alone does not open the final era", () => {
    expect(carState(served("genesis-revokesince-hard"), ERA1_AFTER_REVOKE).state).toBe("deleted-hard");
    expect(carState(served("genesis-revokesince-hard"), ERA0).state).toBe("sold");
  });
  it("genesis-move-hard: the old account's opening of the era is moved, the new account's deleted-hard", () => {
    expect(carState(served("genesis-move-hard"), ERA0)).toEqual({ finished: true, state: "moved" });
    expect(carState(served("genesis-move-hard"), MOVED_ERA0).state).toBe("deleted-hard");
  });
  it("an opening for a later era than the final one is incoming; for an earlier one, sold", () => {
    const genesisOnly = served("genesis-soft");
    expect(carState({ ...genesisOnly, deactivated: false }, BUYER_ERA1)).toEqual({ finished: true, state: "incoming" });
    expect(carState(served("genesis-transfer-hard"), ERA0).state).toBe("sold");
  });
  it("genesis-soft: deleted-soft; no control state at all: unfinished", () => {
    expect(carState(served("genesis-soft"), ERA0)).toEqual({
      finished: true,
      state: "deleted-soft",
      deletedAt: DELETED_AT,
    });
    expect(carState(null, ERA0)).toEqual({ finished: false, state: "unfinished" });
  });
});

describe("addCar", () => {
  it("writes the opening before submitting the genesis", async () => {
    const { ctx, events, directory, orgHost } = makeCtx();
    const car = await addCar(ctx);
    expect(car.finished).toBe(true);
    expect(events).toEqual([`put ${VEHICLE_CONTROL}`, "submit car"]);
    const rec = orgHost.store.get(VEHICLE_CONTROL)!.get(car.did)!;
    expect(rec.record).toMatchObject({ controller: PERSON, era: 0 });
    expect(directory.logs.has(car.did)).toBe(true);
    expect(orgHost.putRecord.mock.calls[0]!.slice(0, 3)).toEqual([PERSON, VEHICLE_CONTROL, car.did]);
  });

  it("a failed submit returns finished: false with the cause; finishCar completes the same DID", async () => {
    const { ctx, directory, custody } = makeCtx();
    directory.state.failSubmit = 1;
    const car = await addCar(ctx);
    expect(car.finished).toBe(false);
    expect(car.error).toBeInstanceOf(Error);
    expect((car.error as Error).message).toBe("directory down");
    expect(await listCars(ctx)).toEqual([{ did: car.did, finished: false, state: "unfinished" }]);

    await finishCar(ctx, car.did);
    const log = directory.logs.get(car.did)!;
    expect(log).toHaveLength(1);
    expect(deriveDid(log[0]!)).toBe(car.did);
    expect(log[0]!.rotationKeys).toEqual([(custody as ReturnType<typeof fakeCustody>).made[0]!.didKey]);
    expect(await listCars(ctx)).toEqual([{ did: car.did, finished: true, state: "active" }]);
  });

  it("a finished car carries no error", async () => {
    const { ctx } = makeCtx();
    const car = await addCar(ctx);
    expect(car).toEqual({ did: car.did, finished: true, state: "active" });
  });

  it("a failed opening write rejects and submits nothing (design 4.3)", async () => {
    const { ctx, directory, orgHost } = makeCtx();
    orgHost.putRecord.mockRejectedValueOnce(new Error("org host down"));
    await expect(addCar(ctx)).rejects.toThrow("org host down");
    expect(directory.submit).not.toHaveBeenCalled();
    expect(directory.logs.size).toBe(1); // only the person
  });

  it("the directory refuses a car genesis signed with the wallet, not the custody key", async () => {
    const real = fakeCustody();
    const wallet = k1Signer();
    // Names the custody key in the genesis but signs with the person's wallet.
    const custody: CarCustody = {
      createKey: async () => ({ didKey: (await real.createKey()).didKey, sign: wallet.sign }),
      keys: real.keys,
    };
    const { ctx, directory } = makeCtx({ custody });
    const car = await addCar(ctx);
    expect(car.finished).toBe(false);
    expect(car.error).toBeInstanceOf(DirectoryRejectedError);
    expect(directory.logs.has(car.did)).toBe(false);
  });

  it("finishCar on a finished car submits nothing", async () => {
    const { ctx, directory } = makeCtx();
    const car = await addCar(ctx);
    directory.submit.mockClear();
    await finishCar(ctx, car.did);
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("finishCar picks the right key among several cars", async () => {
    const { ctx, directory } = makeCtx();
    directory.state.failSubmit = 2;
    const a = await addCar(ctx);
    const b = await addCar(ctx);
    await finishCar(ctx, b.did);
    await finishCar(ctx, a.did);
    expect(directory.logs.has(a.did) && directory.logs.has(b.did)).toBe(true);
  });

  it("finishCar without the custody key throws custody_key_missing", async () => {
    const { ctx, directory } = makeCtx();
    directory.state.failSubmit = 1;
    const car = await addCar(ctx);
    ctx.custody = fakeCustody();
    await expect(finishCar(ctx, car.did)).rejects.toMatchObject({ code: "custody_key_missing" });
  });

  it("finishCar for a car with no opening is car_unknown", async () => {
    const { ctx } = makeCtx();
    await expect(finishCar(ctx, "did:dimo:dddddddddddddddddddddddd")).rejects.toMatchObject({ code: "car_unknown" });
  });

  it("the commitment in the genesis opens with the stored opening", async () => {
    const { ctx, directory, orgHost } = makeCtx();
    const car = await addCar(ctx);
    const o = orgHost.store.get(VEHICLE_CONTROL)!.get(car.did)!.record as {
      controller: string;
      era: number;
      salt: string;
    };
    const g = directory.logs.get(car.did)![0]!;
    expect(g.controlCommitment).toBe(controlCommitment(o));
    expect(deriveDid(buildCarGenesis({ custodyKey: g.rotationKeys[0]!, commitment: controlCommitment(o) }))).toBe(
      car.did
    );
  });
});
