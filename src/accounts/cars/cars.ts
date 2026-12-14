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
  verifyControlOpening,
} from "../core/index.js";
import type { ControlState } from "../directory/client.js";
import { DeactivatedError, DidExistsError, UsageError } from "../errors.js";
import type { Signer } from "../signers/types.js";
import type { CarsContext } from "./index.js";

/** The collection of a person's control openings, one per car, keyed by the car's DID. */
export const VEHICLE_CONTROL = "network.dimo.org.vehicleControl";

/**
 * Where a car stands for the person:
 * - `active`: the person's opening opens the current era, and the car is not deleted;
 * - `deleted-soft` / `deleted-hard`: the person's opening opens the final era, which their
 *   tombstone closed (hard when it carries the hard marker);
 * - `moved`: the person's opening is for the final era and once opened it, but no longer does: they
 *   moved the car to another account of theirs (moveCar), which now holds the era, whatever
 *   happened to it since;
 * - `incoming`: a sale or move to the person that has not landed: their opening is for an era after
 *   the final one, or for the final era with no operation of the car's log ever committed to it;
 * - `sold`: the person's opening is for an earlier era than the final one (they sold the car), or
 *   is not theirs, whatever happened to the car since;
 * - `unfinished`: the directory does not know the DID (addCar's submit failed: finishCar).
 *
 * carState reads the eras alone, so it says `moved` for any of the person's openings of the final
 * era that does not open it; listCars reads the car's log for those and says `incoming` when no
 * operation ever committed to the opening (a moveCar to the person that failed, or has not landed).
 */
export type CarState = "active" | "deleted-soft" | "deleted-hard" | "moved" | "incoming" | "sold" | "unfinished";

/**
 * A car. `finished` is whether the directory knows the DID. `deletedAt` is when a deleted car's
 * final era closed (its tombstone's effectiveAt). `error` is why `addCar` left it unfinished: the
 * submit's failure (absent when finished, and from `listCars`).
 */
export type CarEntry = { did: string; finished: boolean; state: CarState; deletedAt?: Date; error?: unknown };

/** The opening in a `vehicleControl` record when it is one of `person`'s; otherwise null. */
export function openingOf(person: string, record: unknown): ControlOpening | null {
  const o = record as Partial<ControlOpening> | null;
  if (o?.controller !== person || typeof o.era !== "number" || typeof o.salt !== "string") return null;
  return { controller: o.controller, era: o.era, salt: o.salt };
}

/** The car's state for the holder of `opening`, from the directory's control state (null: unknown DID). */
export function carState(control: ControlState | null, opening: ControlOpening | null): Omit<CarEntry, "did"> {
  if (control === null) return { finished: false, state: "unfinished" };
  const final = control.eras.at(-1);
  if (!final || opening === null) return { finished: true, state: "sold" };
  if (!verifyControlOpening(final.controlCommitment, opening)) {
    if (opening.era === final.number) return { finished: true, state: "moved" };
    return { finished: true, state: opening.era > final.number ? "incoming" : "sold" };
  }
  if (!control.deactivated) return { finished: true, state: "active" };
  // Keyed off hardDeleted alone: hardDeletedFrom is absent when the final era is the genesis era.
  return {
    finished: true,
    state: control.hardDeleted ? "deleted-hard" : "deleted-soft",
    ...(final.end === null ? {} : { deletedAt: new Date(final.end) }),
  };
}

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
    return { did, finished: false, state: "unfinished", error };
  }
  return { did, finished: true, state: "active" };
}

/**
 * Finishes a car whose genesis was not submitted: reads its opening, recomputes the commitment,
 * and submits the genesis of the custody key that derives `car`. Does nothing when the DID exists.
 * Throws PolicyError `custody_key_missing` when no custody key derives it.
 */
export async function finishCar(ctx: CarsContext, car: string): Promise<void> {
  if (await exists(ctx, car)) return;
  const o = await readOpening(ctx, car);
  const commitment = controlCommitment(o);
  for (const key of await ctx.custody.keys()) {
    const genesis = buildCarGenesis({ custodyKey: key.didKey, commitment });
    if (deriveDid(genesis) !== car) continue;
    await submitGenesis(ctx, key, genesis, car);
    return;
  }
  throw new PolicyError("custody_key_missing", `no custody key derives ${car}`);
}

/** The person's opening for `car`, from their `vehicleControl` record; UsageError `car_unknown` when there is none. */
export async function readOpening(ctx: Pick<CarsContext, "person" | "orgHost">, car: string): Promise<ControlOpening> {
  const rec = await ctx.orgHost.getRecord(ctx.person, VEHICLE_CONTROL, car);
  if (!rec) throw new UsageError("car_unknown", `no opening for ${car} in this repository`);
  const o = openingOf(ctx.person, rec.record);
  if (!o) throw new UsageError("car_unknown", `the opening for ${car} is not this person's`);
  return o;
}

async function exists(ctx: CarsContext, did: string): Promise<boolean> {
  try {
    return (await ctx.directory.resolve(did)) !== null;
  } catch (err) {
    if (err instanceof DeactivatedError) return true;
    throw err;
  }
}

/**
 * The person's cars, from their `vehicleControl` records, each with its state (CarState) from
 * the directory's control state and the person's opening. Reads `/control` once per car, and the
 * car's audit log only for an opening carState reads as `moved`: it is `incoming` when no
 * operation ever committed to it (a move to the person that has not landed), not `moved`. When
 * that log cannot be read (a network error, a 5xx), the car lists as `moved`, carState's answer.
 */
export async function listCars(ctx: Pick<CarsContext, "person" | "directory" | "orgHost">): Promise<CarEntry[]> {
  const records = await ctx.orgHost.listRecords(ctx.person, VEHICLE_CONTROL);
  return Promise.all(
    records.map(async (r) => {
      const opening = openingOf(ctx.person, r.record);
      const state = carState(await ctx.directory.control(r.rkey), opening);
      if (state.state === "moved" && opening !== null) {
        const commitment = controlCommitment(opening);
        let log;
        try {
          log = await ctx.directory.auditLog(r.rkey);
        } catch {
          // One car's log the directory will not serve does not fail the list: carState's answer stands.
          return { did: r.rkey, ...state };
        }
        if (!log.some((e) => e.operation.controlCommitment === commitment)) {
          return { did: r.rkey, finished: true, state: "incoming" as const };
        }
      }
      return { did: r.rkey, ...state };
    })
  );
}
