import {
  buildCarGenesis,
  controlCommitment,
  type ControlOpening,
  deriveDid,
  encodeSigningPayload,
  newControlSalt,
  type Operation,
  PolicyError,
  type UnsignedOperation,
} from "../core/index.js";
import { DeactivatedError, DidExistsError, UsageError } from "../errors.js";
import type { Signer } from "../signers/types.js";
import type { CarsContext } from "./index.js";

/** The collection of a person's control openings, one per car, keyed by the car's DID. */
export const VEHICLE_CONTROL = "network.dimo.org.vehicleControl";

/** A car. `error` is why `addCar` left it unfinished: the submit's failure (absent when finished, and from `listCars`). */
export type CarEntry = { did: string; finished: boolean; error?: unknown };

/** Signs the genesis with the car's custody key and submits it. A DID that exists already counts as submitted. */
async function submitGenesis(ctx: CarsContext, key: Signer, genesis: UnsignedOperation, did: string): Promise<void> {
  const signed: Operation = { ...genesis, sig: await key.sign(encodeSigningPayload(genesis)) };
  try {
    await ctx.directory.submit(did, signed);
  } catch (err) {
    // The same unsigned genesis always derives the same DID, so this DID is the car: an earlier
    // submit whose answer was lost already made it.
    if (err instanceof DidExistsError) return;
    throw err;
  }
}

/**
 * Adds a car (design 4.3): a new custody key, then the opening written to the person's repository,
 * then the genesis signed by the custody key and submitted. The opening comes first, so a failure
 * never leaves a DID nobody lists. When the submit fails, the car is returned `finished: false`
 * with the failure as `error` (the opening is kept): `finishCar` repeats the submit. The repository must be open.
 */
export async function addCar(ctx: CarsContext): Promise<CarEntry> {
  const key = await ctx.custody.createKey();
  const opening: ControlOpening = { controller: ctx.person, era: 0, salt: newControlSalt() };
  const genesis = buildCarGenesis({ custodyKey: key.didKey, commitment: controlCommitment(opening) });
  const did = deriveDid(genesis);
  await ctx.orgHost.putRecord(ctx.person, VEHICLE_CONTROL, did, opening);
  try {
    await submitGenesis(ctx, key, genesis, did);
  } catch (error) {
    return { did, finished: false, error };
  }
  return { did, finished: true };
}

/**
 * Finishes a car whose genesis was not submitted: reads its opening, recomputes the commitment,
 * and submits the genesis of the custody key that derives `car`. Does nothing when the DID exists.
 * Throws PolicyError `custody_key_missing` when no custody key derives it.
 */
export async function finishCar(ctx: CarsContext, car: string): Promise<void> {
  if (await exists(ctx, car)) return;
  const rec = await ctx.orgHost.getRecord(ctx.person, VEHICLE_CONTROL, car);
  if (!rec) throw new UsageError("car_unknown", `no opening for ${car} in this repository`);
  const o = rec.record as Partial<ControlOpening> | null;
  if (o?.controller !== ctx.person || typeof o.era !== "number" || typeof o.salt !== "string") {
    throw new UsageError("car_unknown", `the opening for ${car} is not this person's`);
  }
  const commitment = controlCommitment({ controller: o.controller, era: o.era, salt: o.salt });
  for (const key of await ctx.custody.keys()) {
    const genesis = buildCarGenesis({ custodyKey: key.didKey, commitment });
    if (deriveDid(genesis) !== car) continue;
    await submitGenesis(ctx, key, genesis, car);
    return;
  }
  throw new PolicyError("custody_key_missing", `no custody key derives ${car}`);
}

async function exists(ctx: CarsContext, did: string): Promise<boolean> {
  try {
    return (await ctx.directory.resolve(did)) !== null;
  } catch (err) {
    if (err instanceof DeactivatedError) return true;
    throw err;
  }
}

/** The person's cars, from their `vehicleControl` records. `finished` is whether the directory knows the DID. */
export async function listCars(ctx: CarsContext): Promise<CarEntry[]> {
  const records = await ctx.orgHost.listRecords(ctx.person, VEHICLE_CONTROL);
  return Promise.all(records.map(async (r) => ({ did: r.rkey, finished: await exists(ctx, r.rkey) })));
}
