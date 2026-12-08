import { DID_RE } from "../core/encoding.js";
import {
  assertCarDeleteMode,
  buildCarTombstone,
  type CarDeleteMode,
  computeCid,
  type ControlOpening,
  encodeSigningPayload,
  type Operation,
  PolicyError,
  verifyControlOpening,
} from "../core/index.js";
import type { AuditEntry, DirectoryClient } from "../directory/client.js";
import {
  AccountSdkError,
  DeactivatedError,
  DirectoryRejectedError,
  HeadMovedError,
  InvalidDidError,
  UsageError,
} from "../errors.js";
import { openingOf, readOpening, VEHICLE_CONTROL } from "./cars.js";
import type { CarsContext } from "./index.js";

export interface DeleteCarArgs {
  car: string;
  mode: CarDeleteMode;
  /**
   * The device clock's offset from the servers', in ms: pass the person's Session.clockOffsetMs.
   * The tombstone's effectiveAt is the corrected clock, since the directory refuses one more than
   * 5 minutes from its own.
   */
  clockOffsetMs?: number;
}

/**
 * A car deletion signed but not known to be applied. Like PendingDeletion it is a bearer
 * credential: `signedTombstone` deactivates the car for whoever submits it, while the head stays
 * at `prevCid` and the directory's clock is within 5 minutes of its effectiveAt. Keep it on the
 * device only; CarDeleteIncompleteError holds it non-enumerable.
 */
export interface PendingCarDeletion {
  car: string;
  mode: CarDeleteMode;
  /** The head cid the tombstone was signed against. */
  prevCid: string;
  signedTombstone: Operation;
  /** As CarDeletion.priorErasRetained. */
  priorErasRetained: number[];
}

/** A car deletion the directory applied. */
export interface CarDeletion {
  car: string;
  mode: CarDeleteMode;
  /** The tombstone's cid. */
  cid: string;
  /** The tombstone's effectiveAt: the final era ends here. */
  deletedAt: Date;
  /**
   * Hard only (empty for soft): the earlier eras of this car that the person also controlled, by
   * number, found by their own openings in the versions of their `vehicleControl` record (before
   * a revoke_since, or before they sold the car and bought it back). A hard delete covers only
   * the final era, so these eras keep their history, as after a sale, for the grants that keep
   * history. Tell the person.
   */
  priorErasRetained: number[];
}

export type CarDeleteIncompleteCode = "car_delete_incomplete" | "car_delete_stale";

/**
 * deleteCar (or resumeCarDelete) signed the tombstone but did not see it applied. `pending` is
 * non-enumerable, so error reporters and JSON.stringify leave the signed tombstone out.
 * - `car_delete_incomplete`: the outcome is unknown or the directory was unavailable (a network
 *   error, a 5xx, a 429): call resumeCarDelete(pending), which never signs again.
 * - `car_delete_stale`: the directory refused this tombstone (the head moved, or a 400 such as
 *   an effectiveAt more than 5 minutes from its clock after a late resume): it can never apply.
 *   Call deleteCar again, which signs a fresh one.
 */
export class CarDeleteIncompleteError extends AccountSdkError {
  declare readonly code: CarDeleteIncompleteCode;
  declare readonly pending: PendingCarDeletion;
  constructor(pending: PendingCarDeletion, cause: unknown, code: CarDeleteIncompleteCode = "car_delete_incomplete") {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(code, `car ${pending.car} deletion ${code === "car_delete_stale" ? "cannot apply" : "incomplete"}: ${why}`, {
      cause,
    });
    this.name = "CarDeleteIncompleteError";
    Object.defineProperty(this, "pending", { value: pending, enumerable: false, writable: false, configurable: false });
  }
}

/** One control era as the verified log makes it (did-directory's ResolveControlState). */
type LogEra = { number: number; commitment: string; start: string | null };

/**
 * The eras of a verified car log: the genesis commitment opens era 0, and each dimo_transfer or
 * dimo_revoke_since starts the next at its effectiveAt with its own commitment. A plc_operation
 * on a car keeps the commitment (the directory refuses any other).
 */
function erasOf(log: AuditEntry[]): LogEra[] {
  const eras: LogEra[] = [];
  for (const { operation: op } of log) {
    if (op.prev === null) {
      if (op.type === "plc_operation" && op.controlCommitment !== undefined) {
        eras.push({ number: 0, commitment: op.controlCommitment, start: null });
      }
    } else if (
      (op.type === "dimo_transfer" || op.type === "dimo_revoke_since") &&
      eras.length > 0 &&
      op.controlCommitment !== undefined &&
      op.effectiveAt !== undefined &&
      Number.isFinite(Date.parse(op.effectiveAt))
    ) {
      eras.push({ number: eras.length, commitment: op.controlCommitment, start: op.effectiveAt });
    }
  }
  return eras;
}

/**
 * The person's earlier eras of `car`: those before the final one that an opening of theirs, in
 * any version of their `vehicleControl` record, opens. Reads the repository's commit log only
 * when the car has earlier eras.
 */
async function ownPriorEras(ctx: Pick<CarsContext, "person" | "orgHost">, car: string, eras: LogEra[]) {
  const prior = eras.slice(0, -1);
  if (prior.length === 0) return [];
  const openings: ControlOpening[] = [];
  for (const c of await ctx.orgHost.listCommits(ctx.person)) {
    if (c.collection !== VEHICLE_CONTROL || c.rkey !== car) continue;
    const o = openingOf(ctx.person, c.record);
    if (o) openings.push(o);
  }
  return prior
    .filter((e) => openings.some((o) => o.era === e.number && verifyControlOpening(e.commitment, o)))
    .map((e) => e.number);
}

/**
 * The tombstone's effectiveAt: now on the corrected clock, to the second, but never before the
 * current era's start (the directory refuses that; a sale may have started it a moment ahead).
 */
function effectiveAt(now: Date, eraStart: string | null): Date {
  let t = Math.floor(now.getTime() / 1000) * 1000;
  if (eraStart !== null) t = Math.max(t, Math.ceil(Date.parse(eraStart) / 1000) * 1000);
  return new Date(t);
}

function deleted(pending: PendingCarDeletion): CarDeletion {
  return {
    car: pending.car,
    mode: pending.mode,
    cid: computeCid(pending.signedTombstone),
    deletedAt: new Date(pending.signedTombstone.effectiveAt!),
    priorErasRetained: [...pending.priorErasRetained],
  };
}

/** True when the verified log already ends with this tombstone. */
async function applied(directory: DirectoryClient, car: string, cid: string): Promise<boolean> {
  try {
    return (await directory.auditLog(car)).at(-1)!.cid === cid;
  } catch {
    return false;
  }
}

/** Submit the signed tombstone; a lost answer counts once the verified head is this tombstone. Never signs. */
async function submit(directory: DirectoryClient, pending: PendingCarDeletion): Promise<CarDeletion> {
  try {
    await directory.submit(pending.car, pending.signedTombstone);
  } catch (err) {
    if (!(await applied(directory, pending.car, computeCid(pending.signedTombstone)))) {
      const stale = err instanceof HeadMovedError || err instanceof DirectoryRejectedError;
      throw new CarDeleteIncompleteError(pending, err, stale ? "car_delete_stale" : "car_delete_incomplete");
    }
  }
  return deleted(pending);
}

/**
 * Deletes a car the person controls, soft or hard (CarDeleteMode), with a tombstone signed by
 * its custody key. Before anything is signed it:
 * 1. reads the person's opening for the car (UsageError `car_unknown` when there is none);
 * 2. reads the car's verified audit log (DeactivatedError when it is already deleted);
 * 3. confirms the opening opens the current era's commitment (UsageError `car_not_controlled`
 *    otherwise: the car was sold, or the opening is not its current one);
 * 4. picks the custody key that is the head's rotation key (PolicyError `custody_key_missing`);
 * 5. for hard, finds the person's own earlier eras (CarDeletion.priorErasRetained).
 * Then it signs the tombstone (buildCarTombstone: the marker with `mode`, and effectiveAt from
 * the device clock plus `clockOffsetMs`, never before the current era's start) and submits it.
 *
 * Nothing is revoked: the marker makes the org host refuse the car's final era (hard) or close
 * it (soft) for every grant at once. A failure after signing is CarDeleteIncompleteError with
 * the pending deletion: resumeCarDelete finishes it without signing again.
 *
 * Hard needs the directory, the org hosts and dq that read the marker: an older one reads hard
 * as soft.
 */
export async function deleteCar(ctx: CarsContext, args: DeleteCarArgs): Promise<CarDeletion> {
  const { car, mode } = args;
  if (!DID_RE.test(car)) throw new InvalidDidError(car);
  assertCarDeleteMode(mode);
  const opening = await readOpening(ctx, car);
  const log = await ctx.directory.auditLog(car);
  const head = log.at(-1)!;
  if (head.operation.type === "plc_tombstone") throw new DeactivatedError(car);
  const eras = erasOf(log);
  const current = eras.at(-1);
  if (
    current === undefined ||
    head.operation.controlCommitment !== current.commitment ||
    !verifyControlOpening(current.commitment, opening)
  ) {
    throw new UsageError("car_not_controlled", `${ctx.person}'s opening does not open ${car}'s current era`);
  }
  const key = (await ctx.custody.keys()).find((k) => head.operation.rotationKeys.includes(k.didKey));
  if (!key) throw new PolicyError("custody_key_missing", `no custody key is a rotation key of ${car}`);
  const priorErasRetained = mode === "hard" ? await ownPriorEras(ctx, car, eras) : [];

  const now = new Date((ctx.now ?? (() => new Date()))().getTime() + (args.clockOffsetMs ?? 0));
  const unsigned = buildCarTombstone(head.cid, effectiveAt(now, current.start), mode);
  const pending: PendingCarDeletion = {
    car,
    mode,
    prevCid: head.cid,
    signedTombstone: { ...unsigned, sig: await key.sign(encodeSigningPayload(unsigned)) },
    priorErasRetained,
  };
  return submit(ctx.directory, pending);
}

/**
 * Finishes a PendingCarDeletion without signing again. Done when the verified head is already
 * this tombstone; CarDeleteIncompleteError `car_delete_stale` when the head moved past the cid it
 * was signed against (call deleteCar again); otherwise it submits the stored tombstone, with
 * deleteCar's errors.
 */
export async function resumeCarDelete(
  ctx: Pick<CarsContext, "directory">,
  pending: PendingCarDeletion
): Promise<CarDeletion> {
  let headCid: string;
  try {
    headCid = (await ctx.directory.auditLog(pending.car)).at(-1)!.cid;
  } catch (err) {
    throw new CarDeleteIncompleteError(pending, err);
  }
  if (headCid === computeCid(pending.signedTombstone)) return deleted(pending);
  if (headCid !== pending.prevCid) {
    throw new CarDeleteIncompleteError(
      pending,
      new HeadMovedError(`head is ${headCid}; the tombstone was signed against ${pending.prevCid}`),
      "car_delete_stale"
    );
  }
  return submit(ctx.directory, pending);
}
