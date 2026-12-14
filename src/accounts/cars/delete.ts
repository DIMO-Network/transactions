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
  DidNotFoundError,
  DirectoryRejectedError,
  HeadMovedError,
  InvalidDidError,
  UsageError,
} from "../errors.js";
import { ceilSecond, erasOf, hardDeleteCovers, type LogEra, logState, tombstoneMode } from "./car-log.js";
import { type CarState, openingOf, readOpening, VEHICLE_CONTROL } from "./cars.js";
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
  priorErasRetained: number[] | null;
  /**
   * As CarDeletion.priorErasErased. Missing from a pending deletion an older SDK saved: resuming
   * it reads as empty (the result's own list is always there).
   */
  priorErasErased?: number[];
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
   * Hard only (empty for soft): the earlier eras the hard delete also erases and refuses, by
   * number, from the car's verified log. A hard delete walks back from the final era across the
   * person's own revoke_since and across a sale whose seller consented (an erasable transfer), and
   * stops at an era a protected sale or the genesis opened (hardDeleteReach). These eras may be
   * a previous owner's: tell the person.
   */
  priorErasErased: number[];
  /**
   * Hard only (empty for soft): the earlier eras of this car that the person also controlled but
   * the walk does not reach, by number, found by their own openings in the versions of their
   * `vehicleControl` record (before they sold the car and bought it back under a protected sale).
   * These eras keep their history, as after a sale, for the grants that keep history. Tell the
   * person. null when it is unknown: the org host would not serve the commit log (a hard delete
   * goes ahead regardless).
   */
  priorErasRetained: number[] | null;
}

/** What deleteCar would do, from previewCarDelete. */
export interface CarDeletePreview {
  /**
   * The car's state for the person, from its verified log and their opening. Only `active` can
   * be deleted; `unfinished` means the directory does not know the DID. A car the person moved to
   * another account of theirs reads `sold` (listCars says `moved`).
   */
  state: CarState;
  /** As CarDeletion.priorErasRetained, for an `active` car; empty otherwise. */
  priorErasRetained: number[] | null;
  /** As CarDeletion.priorErasErased, for an `active` car; empty otherwise. */
  priorErasErased: number[];
}

export type CarDeleteIncompleteCode = "car_delete_incomplete" | "car_delete_stale" | "car_delete_clock_skew";

/** The directory's refusal of an effectiveAt outside its window (did-directory's withinSkew). */
const OUT_OF_WINDOW = /effectiveAt must be within \S+ of the directory clock/;

const messages: Record<CarDeleteIncompleteCode, string> = {
  car_delete_incomplete: "incomplete (resumeCarDelete finishes it)",
  car_delete_stale: "cannot apply (call deleteCar again)",
  car_delete_clock_skew:
    "refused: its effectiveAt is more than 5 minutes from the directory's clock (a device clock that is off: pass the session's clockOffsetMs or fix the clock; or a resume more than 5 minutes late); call deleteCar again",
};

/**
 * deleteCar (or resumeCarDelete) signed the tombstone but did not see it applied. `pending` is
 * non-enumerable, so error reporters and JSON.stringify leave the signed tombstone out.
 * - `car_delete_incomplete`: the outcome is unknown or the directory was unavailable (a network
 *   error, a 5xx, a 429): call resumeCarDelete(pending), which never signs again.
 * - `car_delete_stale`: the directory refused this tombstone (the head moved, or another 400): it
 *   can never apply. When another tombstone deleted the car first, `appliedMode` is the mode it
 *   applied with (a person who asked for hard learns the car went soft). Otherwise call
 *   deleteCar again, which signs a fresh one.
 * - `car_delete_clock_skew`: the directory refused the tombstone's effectiveAt as more than 5
 *   minutes from its clock: pass the session's clockOffsetMs (or fix the device clock), and call
 *   deleteCar again.
 */
export class CarDeleteIncompleteError extends AccountSdkError {
  declare readonly code: CarDeleteIncompleteCode;
  declare readonly pending: PendingCarDeletion;
  readonly appliedMode?: CarDeleteMode;
  constructor(
    pending: PendingCarDeletion,
    cause: unknown,
    code: CarDeleteIncompleteCode = "car_delete_incomplete",
    appliedMode?: CarDeleteMode
  ) {
    const why = cause instanceof Error ? cause.message : String(cause);
    const applied = appliedMode === undefined ? "" : ` (another tombstone already deleted it: ${appliedMode})`;
    super(code, `car ${pending.car} deletion ${messages[code]}${applied}: ${why}`, { cause });
    this.name = "CarDeleteIncompleteError";
    if (appliedMode !== undefined) this.appliedMode = appliedMode;
    Object.defineProperty(this, "pending", { value: pending, enumerable: false, writable: false, configurable: false });
  }
}

/** The earlier eras (before the final one) a hard delete of the final era also erases (hardDeleteCovers). */
const erasedPriorEras = (eras: readonly LogEra[]): number[] =>
  eras
    .slice(0, -1)
    .filter((e) => hardDeleteCovers(eras, e.number))
    .map((e) => e.number);

/**
 * The person's earlier eras of `car` that a hard delete keeps: those it does not cover
 * (hardDeleteCovers) that an opening of theirs, in any version of their `vehicleControl` record,
 * opens. An opening of an era number the log does not hold is never reported kept: the delete
 * covers it, failing safe. Reads the repository's commit log only when there are such eras; null
 * when the host will not serve it.
 */
async function ownPriorEras(
  ctx: Pick<CarsContext, "person" | "orgHost">,
  car: string,
  eras: LogEra[]
): Promise<number[] | null> {
  const prior = eras.filter((e) => !hardDeleteCovers(eras, e.number));
  if (prior.length === 0) return [];
  let commits;
  try {
    commits = await ctx.orgHost.listCommits(ctx.person);
  } catch {
    return null;
  }
  const openings: ControlOpening[] = [];
  for (const c of commits) {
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
  const t = Math.floor(now.getTime() / 1000) * 1000;
  return new Date(eraStart === null ? t : Math.max(t, ceilSecond(eraStart)));
}

function deleted(pending: PendingCarDeletion): CarDeletion {
  return {
    car: pending.car,
    mode: pending.mode,
    cid: computeCid(pending.signedTombstone),
    deletedAt: new Date(pending.signedTombstone.effectiveAt!),
    // Absent in a pending deletion an older SDK saved, before the field existed.
    priorErasErased: [...(pending.priorErasErased ?? [])],
    priorErasRetained: pending.priorErasRetained === null ? null : [...pending.priorErasRetained],
  };
}

/** The verified head, or undefined when it cannot be read. */
async function headOf(directory: DirectoryClient, car: string): Promise<AuditEntry | undefined> {
  try {
    return (await directory.auditLog(car)).at(-1);
  } catch {
    return undefined;
  }
}

/** The mode of a tombstone other than ours that the head shows applied. */
const otherTombstone = (head: AuditEntry | undefined, ours: string): CarDeleteMode | undefined =>
  head && head.cid !== ours && head.operation.type === "plc_tombstone" ? tombstoneMode(head.operation) : undefined;

/** Submit the signed tombstone; a lost answer counts once the verified head is this tombstone. Never signs. */
async function submit(directory: DirectoryClient, pending: PendingCarDeletion): Promise<CarDeletion> {
  const ours = computeCid(pending.signedTombstone);
  try {
    await directory.submit(pending.car, pending.signedTombstone);
  } catch (err) {
    const head = await headOf(directory, pending.car);
    if (head?.cid === ours) return deleted(pending);
    if (err instanceof DirectoryRejectedError && OUT_OF_WINDOW.test(err.message)) {
      throw new CarDeleteIncompleteError(pending, err, "car_delete_clock_skew");
    }
    const stale = err instanceof HeadMovedError || err instanceof DirectoryRejectedError;
    throw new CarDeleteIncompleteError(
      pending,
      err,
      stale ? "car_delete_stale" : "car_delete_incomplete",
      otherTombstone(head, ours)
    );
  }
  return deleted(pending);
}

/** What deleteCar reads before it signs: the opening, the verified log, its eras and the state. */
async function inspect(ctx: Pick<CarsContext, "person" | "orgHost" | "directory">, car: string, mode: CarDeleteMode) {
  if (!DID_RE.test(car)) throw new InvalidDidError(car);
  assertCarDeleteMode(mode);
  const opening = await readOpening(ctx, car);
  const log = await ctx.directory.auditLog(car);
  const eras = erasOf(log);
  return { opening, log, eras, state: logState(log, opening) };
}

/**
 * What deleteCar(ctx, { car, mode }) would do, read-only, so the person sees it before they
 * confirm: the car's state (only `active` can be deleted) and, for hard, priorErasErased (the
 * earlier eras it would also erase, perhaps a previous owner's) and priorErasRetained (the
 * person's own earlier eras that keep their history; null when unknown). Throws as deleteCar does
 * for an invalid DID or mode and a car with no opening; a DID the directory does not know is
 * `unfinished`.
 */
export async function previewCarDelete(
  ctx: Pick<CarsContext, "person" | "orgHost" | "directory">,
  args: Pick<DeleteCarArgs, "car" | "mode">
): Promise<CarDeletePreview> {
  let seen;
  try {
    seen = await inspect(ctx, args.car, args.mode);
  } catch (err) {
    if (err instanceof DidNotFoundError) return { state: "unfinished", priorErasRetained: [], priorErasErased: [] };
    throw err;
  }
  const hard = seen.state === "active" && args.mode === "hard";
  const retained = hard ? await ownPriorEras(ctx, args.car, seen.eras) : [];
  return { state: seen.state, priorErasRetained: retained, priorErasErased: hard ? erasedPriorEras(seen.eras) : [] };
}

/**
 * Deletes a car the person controls, soft or hard (CarDeleteMode), with a tombstone signed by
 * its custody key. Before anything is signed it:
 * 1. reads the person's opening for the car (UsageError `car_unknown` when there is none);
 * 2. reads the car's verified audit log (DeactivatedError when it is already deleted);
 * 3. confirms the opening opens the current era's commitment (UsageError `car_not_controlled`
 *    otherwise: the car was sold, or the opening is not its current one);
 * 4. picks the custody key that is the head's rotation key (PolicyError `custody_key_missing`);
 * 5. for hard, finds the earlier eras it also erases (CarDeletion.priorErasErased, from the log)
 *    and the person's own earlier eras it does not reach (CarDeletion.priorErasRetained; null
 *    when the org host will not serve its commit log, which does not stop the delete).
 * Then it signs the tombstone (buildCarTombstone: the marker with `mode`, and effectiveAt from
 * the device clock plus `clockOffsetMs`, never before the current era's start) and submits it.
 * previewCarDelete reads the same, without signing, for the person to confirm.
 *
 * Nothing is revoked: the marker makes the org host refuse the eras the hard delete reaches, or
 * close the final era (soft), for every grant at once. A failure after signing is
 * CarDeleteIncompleteError with the pending deletion: resumeCarDelete finishes it without signing
 * again.
 *
 * Hard needs the directory, the org hosts and dq that read the marker: an older one reads hard
 * as soft. Erasing the earlier eras (priorErasErased) needs ones that walk back as well: an older
 * one covers only the final era.
 */
export async function deleteCar(ctx: CarsContext, args: DeleteCarArgs): Promise<CarDeletion> {
  const { car, mode } = args;
  const { opening, log, eras } = await inspect(ctx, car, mode);
  const head = log.at(-1)!;
  if (head.operation.type === "plc_tombstone") throw new DeactivatedError(car);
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
  const priorErasErased = mode === "hard" ? erasedPriorEras(eras) : [];

  const now = new Date((ctx.now ?? (() => new Date()))().getTime() + (args.clockOffsetMs ?? 0));
  const unsigned = buildCarTombstone(head.cid, effectiveAt(now, current.start), mode);
  const pending: PendingCarDeletion = {
    car,
    mode,
    prevCid: head.cid,
    signedTombstone: { ...unsigned, sig: await key.sign(encodeSigningPayload(unsigned)) },
    priorErasRetained,
    priorErasErased,
  };
  return submit(ctx.directory, pending);
}

/**
 * Finishes a PendingCarDeletion without signing again. Done when the verified head is already
 * this tombstone; CarDeleteIncompleteError `car_delete_stale` when the head moved past the cid it
 * was signed against (with `appliedMode` when another tombstone deleted the car; else call
 * deleteCar again); otherwise it submits the stored tombstone, with deleteCar's errors.
 */
export async function resumeCarDelete(
  ctx: Pick<CarsContext, "directory">,
  pending: PendingCarDeletion
): Promise<CarDeletion> {
  let head: AuditEntry;
  try {
    head = (await ctx.directory.auditLog(pending.car)).at(-1)!;
  } catch (err) {
    throw new CarDeleteIncompleteError(pending, err);
  }
  const ours = computeCid(pending.signedTombstone);
  if (head.cid === ours) return deleted(pending);
  if (head.cid !== pending.prevCid) {
    throw new CarDeleteIncompleteError(
      pending,
      new HeadMovedError(`head is ${head.cid}; the tombstone was signed against ${pending.prevCid}`),
      "car_delete_stale",
      otherTombstone(head, ours)
    );
  }
  return submit(ctx.directory, pending);
}
