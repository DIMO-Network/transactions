import { DID_RE } from "../core/encoding.js";
import {
  buildCarMove,
  type CarGrant,
  computeCid,
  controlCommitment,
  type ControlOpening,
  type CustodyAcceptanceFields,
  encodeSigningPayload,
  newControlSalt,
  type Operation,
  PolicyError,
  signCustodyAcceptance,
  verifyControlOpening,
  verifyCustodyAcceptance,
} from "../core/index.js";
import type { AuditEntry } from "../directory/client.js";
import { DeactivatedError, InvalidDidError, UsageError } from "../errors.js";
import type { Signer } from "../signers/types.js";
import { custodyChangeAt, erasOf, type LogEra } from "./car-log.js";
import { openingOf, readOpening, VEHICLE_CONTROL } from "./cars.js";
import type { CarsContext } from "./index.js";
import { listShares, revokeShare, shareCar } from "./sharing.js";

/**
 * A finished moveCar. `era` is the era the car stays in (moved, never a new one). The counts cover
 * the old account's grants of the car that this call found: `reissued`, those the new account
 * holds now (re-issued by this call, or by an earlier call that stopped before revoking the old
 * grant); `revoked`, those this call revoked (all of them).
 */
export type CarMove = { car: string; era: number; reissued: number; revoked: number };

export type MoveCarOptions = {
  /**
   * The device clock's offset from the servers', in ms: pass the session's clockOffsetMs. The
   * move's effectiveAt is the corrected clock (custodyChangeAt), since the directory refuses one
   * more than 5 minutes from its own.
   */
  clockOffsetMs?: number;
};

export const clock = (ctx: CarsContext): Date => (ctx.now ?? (() => new Date()))();

/** The person's opening of `car`, or null when their repository holds none of theirs. */
export async function openingIn(ctx: CarsContext, car: string): Promise<ControlOpening | null> {
  const rec = await ctx.orgHost.getRecord(ctx.person, VEHICLE_CONTROL, car);
  return rec ? openingOf(ctx.person, rec.record) : null;
}

/**
 * The opening the account taking a car writes for era `era`: the one it already holds for that era
 * when no operation of the log ever committed to it (an earlier moveCar or acceptTransfer wrote it,
 * and its move or sale did not land: if that lands late, it still opens with this one), else a
 * fresh one. An opening the log once used (the account held the era before) is never committed to
 * again.
 */
export function openingToUse(
  to: CarsContext,
  held: ControlOpening | null,
  era: number,
  log: AuditEntry[]
): ControlOpening {
  if (held?.era === era) {
    const commitment = controlCommitment(held);
    if (!log.some((e) => e.operation.controlCommitment === commitment)) return held;
  }
  return { controller: to.person, era, salt: newControlSalt() };
}

/**
 * Checks the person controls the car now, from its verified log: DeactivatedError for a deleted
 * car, UsageError `car_not_controlled` when `opening` does not open the current era (sold, or
 * moved already), PolicyError `custody_key_missing` when no custody key of the person is the
 * head's rotation key. Returns the head, the current era and that key.
 */
export async function controlledHead(
  ctx: CarsContext,
  car: string,
  opening: ControlOpening,
  log: AuditEntry[]
): Promise<{ head: AuditEntry; current: LogEra; key: Signer }> {
  const head = log.at(-1)!;
  const current = erasOf(log).at(-1);
  if (head.operation.type === "plc_tombstone") throw new DeactivatedError(car);
  if (
    current === undefined ||
    head.operation.controlCommitment !== current.commitment ||
    !verifyControlOpening(current.commitment, opening)
  ) {
    throw new UsageError("car_not_controlled", `${ctx.person}'s opening does not open ${car}'s current era`);
  }
  const key = (await ctx.custody.keys()).find((k) => head.operation.rotationKeys.includes(k.didKey));
  if (!key) {
    throw new PolicyError("custody_key_missing", `no custody key of ${ctx.person} is a rotation key of ${car}`);
  }
  return { head, current, key };
}

/**
 * The new custody key's acceptance proof of `f`, checked before it leaves: PolicyError
 * `custody_acceptance_invalid` when the key's signature does not verify as its acceptance.
 */
export async function acceptCustody(custody: Signer, f: CustodyAcceptanceFields): Promise<string> {
  const proof = await signCustodyAcceptance(custody, f);
  if (!(await verifyCustodyAcceptance(f, custody.didKey, proof))) {
    throw new PolicyError(
      "custody_acceptance_invalid",
      `the new custody key ${custody.didKey} did not accept the ${f.kind} of ${f.car} to ${f.to}`
    );
  }
  return proof;
}

/** Submits a signed dimo_move or dimo_transfer; a lost answer counts once the verified head is this operation. */
export async function submitCustodyChange(ctx: CarsContext, car: string, signed: Operation): Promise<void> {
  try {
    await ctx.directory.submit(car, signed);
  } catch (err) {
    let head: AuditEntry | undefined;
    try {
      head = (await ctx.directory.auditLog(car)).at(-1);
    } catch {
      throw err;
    }
    if (head?.cid === computeCid(signed)) return;
    throw err;
  }
}

/** The terms a re-issued grant copies, and what makes two grants the same. */
type GrantTerms = Pick<CarGrant, "to" | "vehicle" | "abilities" | "purpose" | "clients" | "validTo">;

export const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
};

/**
 * The same grant terms: grantee, car, abilities (as a set), purpose (absent reads as shareCar's
 * default, "login"), clients (as a set; absent is the same as none) and validTo (to the
 * millisecond, the precision a grant keeps; absent is open-ended). A re-issued grant copies exactly
 * these, so it matches the grant it came from and a resume never re-issues it twice; two grants
 * that differ in any of them are both re-issued, so no app loses access a grant gave it.
 */
function sameGrant(a: GrantTerms, b: GrantTerms): boolean {
  return (
    a.to === b.to &&
    a.vehicle === b.vehicle &&
    sameSet(a.abilities, b.abilities) &&
    (a.purpose ?? "login") === (b.purpose ?? "login") &&
    sameSet(a.clients ?? [], b.clients ?? []) &&
    a.validTo?.getTime() === b.validTo?.getTime()
  );
}

/**
 * Re-issues each of `from`'s grants of `car` from `to` (same grantee, abilities, purpose, clients
 * and validTo; validity starts now, as shareCar's does), then revokes `from`'s. A grant `to`
 * already holds with the same terms (sameGrant) is not re-issued. An expired grant, or one to `to`
 * itself (it controls the car now), is revoked and not re-issued.
 */
async function carryShares(from: CarsContext, to: CarsContext, car: string): Promise<Omit<CarMove, "car" | "era">> {
  let reissued = 0;
  let revoked = 0;
  const old = (await listShares(from)).filter((g) => g.vehicle === car);
  if (old.length === 0) return { reissued, revoked };
  const held: GrantTerms[] = (await listShares(to)).filter((g) => g.vehicle === car);
  const at = clock(to);
  for (const g of old) {
    if (g.to !== to.person && (g.validTo === undefined || g.validTo > at)) {
      if (!held.some((h) => sameGrant(h, g))) {
        await shareCar(to, {
          vehicle: car,
          to: g.to,
          abilities: g.abilities,
          ...(g.purpose === undefined ? {} : { purpose: g.purpose }),
          ...(g.clients === undefined ? {} : { clients: g.clients }),
          ...(g.validTo === undefined ? {} : { validTo: g.validTo }),
        });
        held.push(g);
      }
      reissued++;
    }
    await revokeShare(from, g.uri);
    revoked++;
  }
  return { reissued, revoked };
}

/**
 * Moves a car from one of the owner's accounts to another (design S3): no new era and no data
 * moves, so the whole history of the era stays readable from the new account; the old account's
 * shares of the car are re-issued from the new account (apps exchange again and find them). Both
 * accounts' contexts are needed: `from` controls the car now, `to` takes it.
 *
 * 1. Reads `from`'s opening (UsageError `car_unknown`) and the car's verified audit log: the head
 *    and the current era.
 * 2. Checks `from` controls it: DeactivatedError for a deleted car, UsageError
 *    `car_not_controlled` when `from`'s opening does not open the current era (sold, or moved
 *    already), PolicyError `custody_key_missing` when no custody key of `from` is the head's
 *    rotation key. Nothing is written before these pass.
 * 3. `to` creates a custody key and writes its opening `{to.person, era, salt}` to its
 *    `vehicleControl` record (as addCar does: before the submit, so the car is never unlisted).
 * 4. `to`'s new key signs custody acceptance v2 (kind move) over the opening's commitment;
 *    `from` verifies it (PolicyError `custody_acceptance_invalid`) and signs the dimo_move with
 *    its head custody key (buildCarMove, effectiveAt from custodyChangeAt on `from`'s clock plus
 *    `clockOffsetMs`), then submits it. A lost answer counts once the verified head is the move.
 * 5. Each of `from`'s grants of the car: `to` re-issues it (shareCar), then `from` revokes it
 *    (revokeShare); see CarMove for the counts.
 *
 * Resumable: call it again after any failure. When the log already shows the move to `to`'s
 * opening (the era `from`'s opening is for, now opened by `to`'s), it goes straight to step 5,
 * signing nothing; a grant `to` already holds with the same terms (grantee, car, abilities,
 * purpose, clients, validTo) is not re-issued, so a re-run never duplicates one.
 * A retry before the move landed keeps `to`'s opening, so a late landing of the first move still
 * opens with it. Throws UsageError `self_move` when both contexts are the same person, and
 * InvalidDidError for a car that is not a did:dimo DID, before any request.
 */
export async function moveCar(
  from: CarsContext,
  to: CarsContext,
  car: string,
  opts: MoveCarOptions = {}
): Promise<CarMove> {
  if (typeof car !== "string" || !DID_RE.test(car)) throw new InvalidDidError(car);
  if (from.person === to.person) {
    throw new UsageError("self_move", "a car moves between two different accounts of the owner");
  }

  const fromOpening = await readOpening(from, car);
  const log = await from.directory.auditLog(car);
  const final = erasOf(log).at(-1);
  const toOpening = await openingIn(to, car);
  if (
    final !== undefined &&
    toOpening !== null &&
    toOpening.era === final.number &&
    fromOpening.era === final.number &&
    verifyControlOpening(final.commitment, toOpening)
  ) {
    // The move landed (an earlier call stopped after its submit): finish the shares.
    return { car, era: final.number, ...(await carryShares(from, to, car)) };
  }

  const { head, current, key } = await controlledHead(from, car, fromOpening, log);

  const custody = await to.custody.createKey();
  const opening = openingToUse(to, toOpening, current.number, log);
  if (opening !== toOpening) await to.orgHost.putRecord(to.person, VEHICLE_CONTROL, car, opening);
  const commitment = controlCommitment(opening);

  const accepted: CustodyAcceptanceFields = { car, to: to.person, era: current.number, kind: "move", commitment };
  await acceptCustody(custody, accepted);
  const now = new Date(clock(from).getTime() + (opts.clockOffsetMs ?? 0));
  const unsigned = buildCarMove({
    did: car,
    head: head.operation,
    prev: head.cid,
    rotationKeys: [custody.didKey],
    controlCommitment: commitment,
    effectiveAt: custodyChangeAt(now, current.start),
  });
  await submitCustodyChange(from, car, { ...unsigned, sig: await key.sign(encodeSigningPayload(unsigned)) });
  return { car, era: current.number, ...(await carryShares(from, to, car)) };
}
