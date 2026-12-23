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
  type ReadAbility,
  signCustodyAcceptance,
  verifyControlOpening,
  verifyCustodyAcceptance,
} from "../core/index.js";
import type { AuditEntry } from "../directory/client.js";
import { AccountSdkError, DeactivatedError, InvalidDidError, UsageError, type UsageErrorCode } from "../errors.js";
import type { Signer } from "../signers/types.js";
import { custodyChangeAt, erasOf, type LogEra } from "./car-log.js";
import { openingOf, readOpening, VEHICLE_CONTROL } from "./cars.js";
import type { CarsContext } from "./index.js";
import { listShares, revokeShare, SALE_SUMMARY_PURPOSE, shareCar } from "./sharing.js";

/**
 * One of the old account's grants that moveCar revoked without re-issuing, because shareCar refuses
 * it for good (it would on every re-run): `code` and `message` are shareCar's UsageError, such as
 * `car_deleted` (the new account deleted the car) or `client_is_grantee` (a grant written
 * elsewhere whose clients include its grantee). `uri` is the old grant's (revoked), `to` and
 * `abilities` its grantee and abilities: that app has lost this access, so tell the person.
 */
export type DroppedShare = { uri: string; to: string; abilities: ReadAbility[]; code: UsageErrorCode; message: string };

/**
 * A finished moveCar. `era` is the era the car stays in (moved, never a new one). The counts cover
 * the old account's grants of the car that this call found, sale-summary grants aside (moveCar
 * leaves those where they are): `reissued`, those the new account holds now (re-issued by this
 * call, or by an earlier call that stopped before revoking the old grant); `revoked`, those this
 * call revoked (all of them); `dropped`, those revoked without a re-issue because shareCar refuses
 * them for good (DroppedShare).
 */
export type CarMove = { car: string; era: number; reissued: number; revoked: number; dropped: DroppedShare[] };

/** What moveCar did with the old account's grants before it stopped. */
type Carried = { reissued: number; revoked: number; remaining: number | null; dropped: DroppedShare[] };

/**
 * moveCar's move landed (the car is the new account's now: `to` controls it, `from` lists it
 * `moved`), but carrying the old account's grants over did not finish: `cause` is the failure.
 * Call moveCar again with both contexts: it signs nothing, re-issues what is left and revokes the
 * rest, never twice. Until then apps whose grant is not re-issued yet have no access.
 * `reissued`, `revoked` and `dropped` are as CarMove's, so far; `remaining` is how many of the old
 * account's grants of the car are not revoked yet, null when it stopped before listing them (the
 * directory did not show the move yet: a read that lags).
 */
export class CarMoveIncompleteError extends AccountSdkError {
  declare readonly code: "car_move_incomplete";
  readonly car: string;
  readonly from: string;
  readonly to: string;
  readonly era: number;
  readonly reissued: number;
  readonly revoked: number;
  readonly remaining: number | null;
  readonly dropped: readonly DroppedShare[];
  /** `cause` undefined: the directory did not show the move within moveCar's wait (reads that lag). */
  constructor(m: { car: string; from: string; to: string; era: number } & Carried, cause?: unknown) {
    const why =
      cause === undefined
        ? "the directory does not show the move yet"
        : cause instanceof Error
          ? cause.message
          : String(cause);
    const left = m.remaining === null ? "" : ` (${m.remaining} grant${m.remaining === 1 ? "" : "s"} left)`;
    super(
      "car_move_incomplete",
      `${m.car} moved from ${m.from} to ${m.to}, but its grants were not all carried over${left}: ${why}; call moveCar again`,
      cause === undefined ? undefined : { cause }
    );
    this.name = "CarMoveIncompleteError";
    this.car = m.car;
    this.from = m.from;
    this.to = m.to;
    this.era = m.era;
    this.reissued = m.reissued;
    this.revoked = m.revoked;
    this.remaining = m.remaining;
    this.dropped = [...m.dropped];
  }
}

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

/** Submits a signed dimo_move; a lost answer counts once the verified head is this operation. */
async function submitCustodyChange(ctx: CarsContext, car: string, signed: Operation): Promise<void> {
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
 * Re-issues one grant from `to` (shareCar). Returns shareCar's refusal when it refuses the grant
 * for good (a UsageError other than `car_not_controlled`, which a lagging read gives too), and
 * throws any other failure.
 */
async function reissue(to: CarsContext, car: string, g: GrantTerms): Promise<UsageError | undefined> {
  try {
    await shareCar(to, {
      vehicle: car,
      to: g.to,
      abilities: g.abilities,
      ...(g.purpose === undefined ? {} : { purpose: g.purpose }),
      ...(g.clients === undefined ? {} : { clients: g.clients }),
      ...(g.validTo === undefined ? {} : { validTo: g.validTo }),
    });
    return undefined;
  } catch (err) {
    if (err instanceof UsageError && err.code !== "car_not_controlled") return err;
    throw err;
  }
}

/**
 * Re-issues each of `from`'s grants of `car` from `to` (same grantee, abilities, purpose, clients
 * and validTo; validity starts now, as shareCar's does), then revokes `from`'s, counting into
 * `done` as it goes. A grant `to` already holds with the same terms (sameGrant) is not re-issued.
 * An expired grant, or one to `to` itself (it controls the car now), is revoked and not re-issued.
 * One shareCar refuses for good (reissue) is revoked and listed in `done.dropped`. Sale-summary
 * grants (SALE_SUMMARY_PURPOSE) are left alone: each belongs to a sale `from` made, covers eras
 * `from` keeps, and is the buyer's, so it is neither re-issued nor revoked.
 */
async function carryShares(from: CarsContext, to: CarsContext, car: string, done: Carried): Promise<void> {
  const old = (await listShares(from)).filter((g) => g.vehicle === car && g.purpose !== SALE_SUMMARY_PURPOSE);
  done.remaining = old.length;
  if (old.length === 0) return;
  const held: GrantTerms[] = (await listShares(to)).filter((g) => g.vehicle === car);
  const at = clock(to);
  for (const g of old) {
    if (g.to !== to.person && (g.validTo === undefined || g.validTo > at)) {
      const alreadyHeld = held.some((h) => sameGrant(h, g));
      const refused = alreadyHeld ? undefined : await reissue(to, car, g);
      if (refused) {
        done.dropped.push({
          uri: g.uri,
          to: g.to,
          abilities: g.abilities,
          code: refused.code,
          message: refused.message,
        });
      } else {
        if (!alreadyHeld) held.push(g);
        done.reissued++;
      }
    }
    await revokeShare(from, g.uri);
    done.revoked++;
    done.remaining--;
  }
}

/** The waits between reads of a car's log after its move was submitted: a mirror lags by seconds. */
const MOVE_READ_BACKOFF_MS = [250, 500, 1000, 2000, 4000];
/** The longest moveCar waits for the directory to show its move, on the context's clock. */
const MOVE_READ_BUDGET_MS = 10_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** awaitMove's answer when the log showed the move. */
const SEEN = Symbol("seen");

/**
 * Waits until the verified log of `car` holds the operation `cid` (the move just submitted): reads
 * it, and while it does not (or the read fails), waits (MOVE_READ_BACKOFF_MS, `ctx.sleep`) and
 * reads again, never past MOVE_READ_BUDGET_MS on `ctx`'s clock. Returns SEEN, or once that runs
 * out the last read's failure (undefined when the reads answered but lag).
 */
async function awaitMove(ctx: CarsContext, car: string, cid: string): Promise<typeof SEEN | unknown> {
  const sleep = ctx.sleep ?? defaultSleep;
  const deadline = clock(ctx).getTime() + MOVE_READ_BUDGET_MS;
  let failure: unknown;
  for (let i = 0; ; i++) {
    try {
      if ((await ctx.directory.auditLog(car)).some((e) => e.cid === cid)) return SEEN;
      failure = undefined;
    } catch (err) {
      failure = err;
    }
    const wait = MOVE_READ_BACKOFF_MS[i];
    if (wait === undefined || clock(ctx).getTime() + wait > deadline) break;
    await sleep(wait);
  }
  return failure;
}

/**
 * The part of moveCar after its move is known to have landed: waits for the directory to show it
 * (`landed`, the move's cid, when it was just submitted), then carries the grants. Any failure is
 * CarMoveIncompleteError, with what was done so far.
 */
async function finishMove(
  from: CarsContext,
  to: CarsContext,
  car: string,
  era: number,
  landed?: string
): Promise<CarMove> {
  const done: Carried = { reissued: 0, revoked: 0, remaining: null, dropped: [] };
  const incomplete = (cause?: unknown) =>
    new CarMoveIncompleteError({ car, from: from.person, to: to.person, era, ...done }, cause);
  if (landed !== undefined) {
    const seen = await awaitMove(from, car, landed);
    if (seen !== SEEN) throw incomplete(seen);
  }
  try {
    await carryShares(from, to, car, done);
  } catch (err) {
    throw incomplete(err);
  }
  return { car, era, reissued: done.reissued, revoked: done.revoked, dropped: done.dropped };
}

/**
 * Moves a car from one of the owner's accounts to another (design S3): no new era and no data
 * moves, so the whole history of the era stays readable from the new account; the old account's
 * shares of the car are re-issued from the new account. An app does not find a re-issued grant
 * by exchanging without a grant URI: its old grant URI answers `revoked`, so it lists its grants
 * again (the org host's `GET /me/delegations?vehicle=<car>`) and exchanges with the re-issued
 * grant's URI. Both accounts' contexts are needed: `from` controls the car now, `to` takes it.
 * `from` needs scopes `read` and `write` (its opening and grants, and revoking them); `to` needs
 * `read` and `write` (its opening, its grants, and re-issuing them) and its own Turnkey session in
 * `custody`.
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
 * 5. Waits for the directory to show the move (a mirror lags by seconds): re-reads the log with
 *    backoff, at most 10 s on `from`'s clock (`from.sleep` waits).
 * 6. Each of `from`'s grants of the car: `to` re-issues it (shareCar), then `from` revokes it
 *    (revokeShare). A grant shareCar refuses for good (a UsageError other than
 *    `car_not_controlled`: `car_deleted` once `to` deleted the car, `client_is_grantee` for one
 *    written elsewhere) is revoked without a re-issue and listed in `dropped`, and the rest go on.
 *    Sale-summary grants (SALE_SUMMARY_PURPOSE) are left alone, on `from`. See CarMove.
 *
 * Once the move is known to have landed (the submit answered, a lost answer was seen at the head,
 * or a re-run found it), any failure of steps 5 and 6 is CarMoveIncompleteError: the car moved,
 * and calling moveCar again finishes the grants. Resumable: call it again after any failure. When
 * the log already shows the move to `to`'s opening (the era `from`'s opening is for, now opened by
 * `to`'s), it goes straight to step 6, signing nothing; a grant `to` already holds with the same
 * terms (grantee, car, abilities, purpose, clients, validTo) is not re-issued, so a re-run never
 * duplicates one. A retry before the move landed keeps `to`'s opening, so a late landing of the
 * first move still opens with it (each such retry makes `to` a new custody key). Throws UsageError
 * `self_move` when both contexts are the same person, and InvalidDidError for a car that is not a
 * did:dimo DID, before any request.
 *
 * A re-issued grant covers the moved era only. A grant of `from`'s that also covered eras `from`
 * keeps (eras before its own revoke_since, or before it sold the car and bought it back) is
 * revoked all the same, so the app loses that earlier history. listShares skips grants the SDK
 * cannot decode, so moveCar neither re-issues nor revokes them: they stop verifying once the car
 * moves, and verify again if it moves back.
 *
 * A car connected to a node (connectVehicle) keeps its address in the document, as the directory
 * wants. The relay's grant is one of those listShares skips: it was the old account's word, so
 * nothing is sent after the move until the new account connects the car itself. The new account
 * can also just take the address away (disconnectVehicle).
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
    return finishMove(from, to, car, final.number);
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
    log: log.map((e) => e.operation),
  });
  const signed = { ...unsigned, sig: await key.sign(encodeSigningPayload(unsigned)) };
  await submitCustodyChange(from, car, signed);
  return finishMove(from, to, car, current.number, computeCid(signed));
}
