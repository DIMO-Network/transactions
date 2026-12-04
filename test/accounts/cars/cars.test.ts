import { describe, expect, it } from "vitest";

import { addCar, finishCar, listCars, VEHICLE_CONTROL } from "../../../src/accounts/cars/index.js";
import { buildCarGenesis, controlCommitment, deriveDid } from "../../../src/accounts/core/index.js";
import { DirectoryRejectedError } from "../../../src/accounts/errors.js";
import type { CarCustody } from "../../../src/accounts/signers/turnkey-custody.js";
import { k1Signer } from "../helpers.js";
import { fakeCustody, makeCtx, PERSON } from "./fakes.js";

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
    expect(await listCars(ctx)).toEqual([{ did: car.did, finished: false }]);

    await finishCar(ctx, car.did);
    const log = directory.logs.get(car.did)!;
    expect(log).toHaveLength(1);
    expect(deriveDid(log[0]!)).toBe(car.did);
    expect(log[0]!.rotationKeys).toEqual([(custody as ReturnType<typeof fakeCustody>).made[0]!.didKey]);
    expect(await listCars(ctx)).toEqual([{ did: car.did, finished: true }]);
  });

  it("a finished car carries no error", async () => {
    const { ctx } = makeCtx();
    const car = await addCar(ctx);
    expect(car).toEqual({ did: car.did, finished: true });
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
