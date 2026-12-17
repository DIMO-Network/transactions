import { base64urlnopad } from "@scure/base";

import { isCommitmentFormat } from "../core/control.js";
import { DID_RE } from "../core/encoding.js";
import {
  buildCarTransfer,
  controlCommitment,
  type ControlOpening,
  type CustodyAcceptanceFields,
  decodeDidKey,
  encodeSigningPayload,
  type Operation,
  PolicyError,
  type PriorEraMode,
  type UnsignedOperation,
  verifyControlOpening,
  verifyCustodyAcceptance,
} from "../core/index.js";
import type { AuditEntry } from "../directory/client.js";
import {
  AccountSdkError,
  DeactivatedError,
  DirectoryRejectedError,
  HeadMovedError,
  InvalidDidError,
  UsageError,
} from "../errors.js";
import { custodyChangeAt, erasOf, logState, priorEraMode } from "./car-log.js";
import { type CarEntry, readOpening, VEHICLE_CONTROL } from "./cars.js";
import type { CarsContext } from "./index.js";
import { acceptCustody, clock, controlledHead, openingIn, openingToUse, sameSet } from "./move.js";
import { listShares, revokeShare, SALE_SUMMARY_PURPOSE, shareCar } from "./sharing.js";

export { SALE_SUMMARY_PURPOSE };

/** The seller's first step: the car and its current era, the one the sale closes. */
export type TransferStart = { car: string; era: number };

/**
 * The buyer's answer to a TransferStart. `to` is the buyer, `era` the era the sale opens (the
 * start's plus one), `custodyKey` the buyer's new custody key (a did:key) and `commitment` the
 * controlCommitment of the buyer's opening of `era`; `proof` is that key's custody acceptance v2
 * (kind "transfer") of exactly these.
 */
export type TransferAcceptance = {
  car: string;
  to: string;
  era: number;
  custodyKey: string;
  commitment: string;
  proof: string;
};

/**
 * A finished sale. `era` is the era it opened, the buyer's first; `summaryGrant` is the URI of the
 * seller's `summary:read` grant to the buyer: the buyer exchanges it (with this URI) for a summary
 * of the seller's eras. It is null only when sellCar found the sale already landed (a re-run after
 * a lost answer) and the seller's grant to the buyer is gone since (revoked). `priorEra` is the
 * seller's choice the landed transfer records (its prior-era marker; none reads as protected),
 * which can differ from the `erasable` this call was given when an earlier call's sale landed:
 * compare them, and show the person the choice that landed.
 */
export type CarSale = { car: string; era: number; summaryGrant: string | null; priorEra: PriorEraMode };

export type SellCarOptions = {
  /**
   * The seller's choice: may the new owner delete the seller's data from before the sale? false
   * (the default to offer: "No, keep my data") writes the protected prior-era marker; true ("Yes,
   * they can delete it") the erasable one, so a later hard delete by the buyer also erases and
   * refuses the seller's eras. Required: anything but a boolean is PolicyError `prior_era_invalid`.
   */
  erasable: boolean;
  /** The device clock's offset from the servers', in ms: pass the session's clockOffsetMs (see MoveCarOptions). */
  clockOffsetMs?: number;
};

/**
 * sellCar's sale did not happen (the directory refused the transfer, or signing failed: `cause`),
 * and revoking the summary grant it had just made failed too (`revokeError`). The grant
 * `summaryGrant` (its URI) still gives the buyer `summary:read` on the car: revoke it with
 * revokeShare, or let the next startTransfer or sellCar of the car revoke it.
 */
export class SummaryGrantNotRevokedError extends AccountSdkError {
  declare readonly code: "summary_grant_not_revoked";
  readonly summaryGrant: string;
  readonly revokeError: unknown;
  constructor(summaryGrant: string, cause: unknown, revokeError: unknown) {
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
    super(
      "summary_grant_not_revoked",
      `${why(cause)}; the summary grant ${summaryGrant} was not revoked: ${why(revokeError)}`,
      { cause }
    );
    this.name = "SummaryGrantNotRevokedError";
    this.summaryGrant = summaryGrant;
    this.revokeError = revokeError;
  }
}

const CODE_VERSION = 1;
/** Far above any real code (an acceptance is about 500 characters), so a hostile one is refused unread. */
const MAX_CODE_LENGTH = 2048;
const B64URL = /^[A-Za-z0-9_-]+$/;

const isEra = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isCar = (v: unknown): v is string => typeof v === "string" && DID_RE.test(v);

function codeInvalid(what: string, why: string): never {
  throw new UsageError("transfer_code_invalid", `invalid ${what} code: ${why}`);
}

/** base64url (no padding) of the UTF-8 JSON `{"v":1, ...body}`. */
function encodeCode(body: Record<string, unknown>): string {
  return base64urlnopad.encode(new TextEncoder().encode(JSON.stringify({ v: CODE_VERSION, ...body })));
}

/** The inverse of encodeCode: a JSON object with exactly `v` (1) and `fields`. */
function decodeCode(code: unknown, what: string, fields: readonly string[]): Record<string, unknown> {
  if (typeof code !== "string" || code.length === 0) codeInvalid(what, "empty");
  if (code.length > MAX_CODE_LENGTH) codeInvalid(what, `longer than ${MAX_CODE_LENGTH} characters`);
  if (!B64URL.test(code)) codeInvalid(what, "not base64url without padding");
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64urlnopad.decode(code)));
  } catch {
    codeInvalid(what, "not base64url of UTF-8 JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) codeInvalid(what, "not a JSON object");
  const obj = body as Record<string, unknown>;
  const want = ["v", ...fields].sort();
  if (Object.keys(obj).sort().join(",") !== want.join(","))
    codeInvalid(what, `fields are not exactly ${want.join(", ")}`);
  if (obj.v !== CODE_VERSION) codeInvalid(what, `version ${JSON.stringify(obj.v)} is not ${CODE_VERSION}`);
  return obj;
}

/** The code the seller shows the buyer: base64url (no padding) of the UTF-8 JSON `{"v":1,"car","era"}`. */
export function encodeTransferStart(s: TransferStart): string {
  return encodeCode({ car: s.car, era: s.era });
}

/**
 * The inverse of encodeTransferStart. Anything else (another version, a missing or extra field, a
 * car that is not a did:dimo DID, an era that is not a non-negative integer) is UsageError
 * `transfer_code_invalid`.
 */
export function decodeTransferStart(code: string): TransferStart {
  const o = decodeCode(code, "transfer start", ["car", "era"]);
  if (!isCar(o.car)) codeInvalid("transfer start", "car is not a did:dimo DID");
  if (!isEra(o.era)) codeInvalid("transfer start", "era is not a non-negative integer");
  return { car: o.car, era: o.era };
}

/**
 * The code the buyer shows the seller: base64url (no padding) of the UTF-8 JSON
 * `{"v":1,"car","to","era","custodyKey","commitment","proof"}`.
 */
export function encodeTransferAcceptance(a: TransferAcceptance): string {
  return encodeCode({
    car: a.car,
    to: a.to,
    era: a.era,
    custodyKey: a.custodyKey,
    commitment: a.commitment,
    proof: a.proof,
  });
}

/**
 * The inverse of encodeTransferAcceptance, checking each field's form (DIDs, an era of at least 1,
 * a did:key, a commitment, a base64url proof); anything else is UsageError `transfer_code_invalid`.
 * The proof itself is checked by sellCar.
 */
export function decodeTransferAcceptance(code: string): TransferAcceptance {
  const what = "transfer acceptance";
  const o = decodeCode(code, what, ["car", "to", "era", "custodyKey", "commitment", "proof"]);
  if (!isCar(o.car)) codeInvalid(what, "car is not a did:dimo DID");
  if (!isCar(o.to)) codeInvalid(what, "to is not a did:dimo DID");
  if (!isEra(o.era) || o.era < 1) codeInvalid(what, "era is not a positive integer");
  if (typeof o.custodyKey !== "string") return codeInvalid(what, "custodyKey is not a did:key");
  try {
    decodeDidKey(o.custodyKey);
  } catch {
    codeInvalid(what, "custodyKey is not a P-256 or secp256k1 did:key");
  }
  if (typeof o.commitment !== "string" || !isCommitmentFormat(o.commitment)) {
    codeInvalid(what, "commitment is not sha256: plus 32 bytes of base64url");
  }
  if (typeof o.proof !== "string" || !B64URL.test(o.proof)) codeInvalid(what, "proof is not base64url");
  return {
    car: o.car,
    to: o.to,
    era: o.era,
    custodyKey: o.custodyKey,
    commitment: o.commitment as string,
    proof: o.proof,
  };
}

/**
 * The sale's first step, the seller's (design S4): checks the person controls `car` now, revokes
 * every summary grant an earlier sale attempt of this era left (revokeLeftovers), and returns
 * `{car, era}` (era: the current one, which the sale closes) for the buyer, as a code with
 * encodeTransferStart. Throws InvalidDidError, UsageError `car_unknown` (no opening) or
 * `car_not_controlled`, DeactivatedError (a deleted car) or PolicyError `custody_key_missing`, as
 * moveCar does, before any revoke; a failed revoke throws its error.
 */
export async function startTransfer(ctx: CarsContext, car: string): Promise<TransferStart> {
  if (!isCar(car)) throw new InvalidDidError(car);
  const opening = await readOpening(ctx, car);
  const { current } = await controlledHead(ctx, car, opening, await ctx.directory.auditLog(car));
  await revokeLeftovers(ctx, await summaryGrants(ctx, car), current.start);
  return { car, era: current.number };
}

/**
 * The sale's second step, the buyer's: reads the car's verified log, then creates a custody key,
 * writes the buyer's opening `{person, era + 1, salt}` to its `vehicleControl` record (before the
 * sale, so the car lists as `incoming` until it lands) and signs custody acceptance v2 (kind
 * "transfer") with the new key over the opening's commitment. Returns the acceptance for the
 * seller, as a code with encodeTransferAcceptance.
 *
 * Called again before the sale lands, it keeps the opening it wrote (a new custody key each
 * time, as moveCar's retry does), so any of its acceptances sells to the same opening. Before
 * anything is written it throws InvalidDidError (car), UsageError `transfer_code_invalid` (an era
 * that is not a non-negative integer), DeactivatedError (a deleted car), UsageError
 * `self_transfer` (the person controls the car already: their own car, or a sale that landed) or
 * `transfer_stale` (the car is no longer in the code's era: ask the seller for a new code), or
 * DidNotFoundError (no such car).
 */
export async function acceptTransfer(ctx: CarsContext, start: TransferStart): Promise<TransferAcceptance> {
  const { car, era } = start;
  if (!isCar(car)) throw new InvalidDidError(car);
  if (!isEra(era)) codeInvalid("transfer start", `era ${JSON.stringify(era)} is not a non-negative integer`);
  const log = await ctx.directory.auditLog(car);
  if (log.at(-1)!.operation.type === "plc_tombstone") throw new DeactivatedError(car);
  const current = erasOf(log).at(-1);
  const held = await openingIn(ctx, car);
  if (current && held?.era === current.number && verifyControlOpening(current.commitment, held)) {
    // Writing an opening for the next era would replace the one that controls the car now.
    throw new UsageError("self_transfer", `${ctx.person} controls ${car} already`);
  }
  if (current?.number !== era) {
    throw new UsageError(
      "transfer_stale",
      `${car} is in era ${current?.number ?? "none"}, not the code's era ${era}: ask the seller for a new code`
    );
  }

  const custody = await ctx.custody.createKey();
  const opening = openingToUse(ctx, held, era + 1, log);
  if (opening !== held) await ctx.orgHost.putRecord(ctx.person, VEHICLE_CONTROL, car, opening);
  const accepted: CustodyAcceptanceFields = {
    car,
    to: ctx.person,
    era: era + 1,
    kind: "transfer",
    commitment: controlCommitment(opening),
  };
  const proof = await acceptCustody(custody, accepted);
  return { car, to: ctx.person, era: accepted.era, custodyKey: custody.didKey, commitment: accepted.commitment, proof };
}

type Grant = Awaited<ReturnType<typeof listShares>>[number];

/** The person's sale-summary grants of `car` (purpose SALE_SUMMARY_PURPOSE). */
async function summaryGrants(ctx: CarsContext, car: string): Promise<Grant[]> {
  return (await listShares(ctx)).filter((g) => g.vehicle === car && g.purpose === SALE_SUMMARY_PURPOSE);
}

/**
 * Whether a grant was made in the era that started at `eraStart` (null: the genesis era, so
 * always): issued at or after its start. A sale-summary grant made in the seller's current era
 * is an attempt that did not land (a landed sale ends the seller's control); one from an earlier
 * era is a landed sale's (the seller sold the car and later took it back), whose buyer keeps it.
 */
const madeInEra = (g: Grant, eraStart: string | null): boolean =>
  eraStart === null || g.issuedAt.getTime() >= Date.parse(eraStart);

/** The seller's summary grant to `to` made in the era that started at `eraStart`, with sellCar's terms exactly. */
function summaryGrantTo(grants: readonly Grant[], to: string, eraStart: string | null): string | undefined {
  return grants.find(
    (g) =>
      g.to === to &&
      madeInEra(g, eraStart) &&
      sameSet(g.abilities, ["summary:read"]) &&
      g.validTo === undefined &&
      (g.clients ?? []).length === 0
  )?.uri;
}

/**
 * Revokes the leftovers among `grants`: the sale-summary grants made in the current era (it
 * started at `eraStart`) to anyone but `keep`, which sale attempts that did not land left
 * behind. A failed revoke throws its error (the remaining leftovers stay; calling again retries).
 */
async function revokeLeftovers(
  ctx: CarsContext,
  grants: readonly Grant[],
  eraStart: string | null,
  keep?: string
): Promise<void> {
  for (const g of grants) {
    if (g.to !== keep && madeInEra(g, eraStart)) await revokeShare(ctx, g.uri);
  }
}

/**
 * The landed transfer of the sale to `a`'s opening, when it already closed the era the seller's
 * opening opened: the log holds a dimo_transfer to `a`'s commitment, and the era before `a.era` is
 * the one `opening` opens. Matched on the commitment alone, never the custody key: a buyer who
 * accepts again keeps the opening (so the commitment) and makes a new key, and any of their
 * acceptances names the same sale.
 */
function landedSale(log: readonly AuditEntry[], opening: ControlOpening, a: TransferAcceptance): Operation | undefined {
  const eras = erasOf(log);
  const closed = eras[a.era - 1];
  if (
    closed === undefined ||
    eras[a.era] === undefined ||
    opening.era !== closed.number ||
    !verifyControlOpening(closed.commitment, opening)
  ) {
    return undefined;
  }
  return log.find(({ operation: op }) => op.type === "dimo_transfer" && op.controlCommitment === a.commitment)
    ?.operation;
}

/**
 * Revokes the summary grant of a sale that did not happen, then rethrows `err`. When the revoke
 * fails too, throws SummaryGrantNotRevokedError (`err` as its cause): the grant stays until it is
 * revoked (the next startTransfer or sellCar of the car does), or a retry of the same sale reuses
 * it.
 */
async function withdraw(ctx: CarsContext, uri: string, err: unknown): Promise<never> {
  try {
    await revokeShare(ctx, uri);
  } catch (revokeErr) {
    throw new SummaryGrantNotRevokedError(uri, err, revokeErr);
  }
  throw err;
}

/**
 * did-directory's refusals from the checks that follow prev (internal/handlers/validate.go
 * checkUpdate): a 400 for the signature ("invalid signature: ...") or a transition rule ("invalid
 * transition: ...", such as a stale effectiveAt), and the 422 for a full log. Its 400s before prev
 * (a deactivated head, the operation's form or markers), and any status a proxy can answer, say
 * nothing about the head.
 */
const AFTER_PREV_400 = /^invalid (signature|transition): /;
const LOG_FULL_422 = /^operation log is full/;
/** did-directory's 400 for a deactivated head, checked before prev. */
const DEACTIVATED_400 = "invalid transition: DID has been deactivated";

/**
 * Whether the refusal `err` of the transfer `signed` proves the sale did not land, given `log`, a
 * re-read that does not show it:
 * - a refusal from a check after prev (AFTER_PREV_400, LOG_FULL_422): prev matched, so the head was
 *   the one the transfer was signed against, which no sale follows;
 * - the deactivated 400 only when `log` ends in the tombstone: nothing follows a tombstone, so that
 *   log is final, not a lagging read (a lagging one could hide a sale that landed before it);
 * - a HeadMovedError whose `log` has moved past the head the transfer was signed against: another
 *   operation took the car's log on (one that still ends at that head is a lagging read).
 */
function refusalProvesNoSale(err: unknown, log: readonly AuditEntry[], signed: Operation): boolean {
  if (err instanceof HeadMovedError) {
    const signedAgainst = log.findIndex((e) => e.cid === signed.prev);
    return signedAgainst >= 0 && signedAgainst < log.length - 1;
  }
  if (!(err instanceof DirectoryRejectedError)) return false;
  if (err.status === 400 && err.message === DEACTIVATED_400) return log.at(-1)?.operation.type === "plc_tombstone";
  return (
    (err.status === 400 && AFTER_PREV_400.test(err.message)) || (err.status === 422 && LOG_FULL_422.test(err.message))
  );
}

/**
 * Submits the signed transfer and returns the transfer that landed: `signed`, or an earlier
 * call's of the same opening. A failure re-reads the verified log once:
 * - When it shows this sale (this transfer, or an earlier call's to the same opening: a lost
 *   answer), the sale counts, and that transfer is returned.
 * - The summary grant is revoked (withdraw) only for a refusal that proves the sale did not land
 *   (refusalProvesNoSale): the directory's 400s that follow the prev check, its 422 for a full log,
 *   its deactivated 400 when the re-read ends in the tombstone, or a HeadMovedError whose re-read
 *   has moved past the head the transfer was signed against.
 * - Otherwise the error is rethrown and the grant kept, since the sale may have landed: an unknown
 *   outcome (a network error, a 5xx, another status), a re-read that fails, a refusal the
 *   directory answers before prev, or a HeadMovedError whose re-read still ends at (or before)
 *   that head, which means a lagging read (the directory saw the head move, so a log that has not
 *   is stale).
 */
async function submitSale(
  ctx: CarsContext,
  car: string,
  signed: Operation,
  opening: ControlOpening,
  acceptance: TransferAcceptance,
  summaryGrant: string
): Promise<Operation> {
  try {
    await ctx.directory.submit(car, signed);
    return signed;
  } catch (err) {
    let log: AuditEntry[];
    try {
      log = await ctx.directory.auditLog(car);
    } catch {
      throw err;
    }
    const landed = landedSale(log, opening, acceptance);
    if (landed) return landed;
    if (refusalProvesNoSale(err, log, signed)) return withdraw(ctx, summaryGrant, err);
    throw err;
  }
}

/**
 * Refuses a buyer the directory does not hold, or holds deactivated (dimocli's resolveController):
 * UsageError `buyer_unavailable`. A car sold to one would land under a custody key in a deleted
 * account, with nobody left to open it. Any other failure of the read propagates.
 */
async function checkBuyer(ctx: CarsContext, buyer: string): Promise<void> {
  let doc;
  try {
    doc = await ctx.directory.resolve(buyer);
  } catch (err) {
    if (!(err instanceof DeactivatedError)) throw err;
    throw new UsageError(
      "buyer_unavailable",
      `the buyer ${buyer} is deactivated in the directory: it cannot take a car`
    );
  }
  if (doc === null) {
    throw new UsageError("buyer_unavailable", `the buyer ${buyer} is not in the directory: it cannot take a car`);
  }
}

/**
 * The sale's third step, the seller's (design S4, rules 2 and 3):
 *
 * 1. Reads the seller's opening and the car's verified log and checks the seller controls the car
 *    (as startTransfer), then verifies `acceptance`: custody acceptance v2, kind "transfer", of
 *    exactly this car, buyer, commitment and the era the sale opens (the current one plus one) by
 *    `acceptance.custodyKey`; anything else is PolicyError `custody_acceptance_invalid`. Then it
 *    resolves the buyer's DID: one the directory does not hold, or holds deactivated, is
 *    UsageError `buyer_unavailable` (as dimocli refuses such a `--to`).
 * 2. Revokes the leftovers of earlier attempts of this era to anyone but this buyer
 *    (revokeLeftovers; a failed revoke throws its error, before any grant or signature), then
 *    grants the buyer `summary:read` on the car (purpose SALE_SUMMARY_PURPOSE, open-ended) while
 *    the car is still the seller's (shareCar refuses after): under the org host's default
 *    (retainHistory) the grant covers the seller's eras after the sale. The buyer reads the
 *    summary with this grant's URI, never the seller's raw data.
 * 3. Signs the dimo_transfer with the seller's head custody key: custody to the buyer's key, the
 *    buyer's commitment, the prior-era marker from `opts.erasable` (always written), effectiveAt
 *    from custodyChangeAt (the seller's clock plus `clockOffsetMs`, read after step 2, strictly
 *    after the era start). Its other checks run before step 2.
 * 4. Submits it. On a failure it re-reads the log once: a log that shows this sale (a lost
 *    answer, or an earlier call's transfer to the same opening) counts as sold.
 * 5. When a refusal proves the sale did not land (the directory's 400s that follow its prev check,
 *    such as a stale effectiveAt or a signature; its 422 for a full log; its deactivated 400 when
 *    the re-read ends in the tombstone; a HeadMovedError when the re-read log has moved past the
 *    head the transfer was signed against), or signing fails, the summary grant is revoked and the
 *    error is rethrown as is; when that revoke fails too, SummaryGrantNotRevokedError is thrown
 *    (the error as its cause; the grant stays until the next startTransfer or sellCar). Otherwise
 *    the outcome is unknown (a network error, a 5xx or any other status, a re-read that fails, a
 *    400 the directory answers before prev, or a HeadMovedError whose re-read still ends at that
 *    head: a lagging read): the grant is kept, since the sale may have landed; call again.
 *
 * Nothing is written before step 2. Call it again after any failure: once the log shows this
 * sale (a transfer to the acceptance's commitment, so any acceptance of the same buyer's opening)
 * it returns it, signing nothing and resolving nothing, with the summary grant step 2 made (null
 * when it is gone since) and the `priorEra` the landed transfer records, which may be another
 * choice than this call's `opts.erasable` (CarSale). Before that, a summary grant to this buyer an
 * earlier call of this era left is reused, never duplicated. `car` is the car the person means to
 * sell: an acceptance naming any other car is UsageError `transfer_car_mismatch`. Throws that,
 * InvalidDidError, PolicyError `prior_era_invalid` (`opts.erasable` not a boolean) or UsageError
 * `self_transfer` (the acceptance is the seller's own) before any request; UsageError
 * `car_unknown` or `car_not_controlled`, DeactivatedError and PolicyError `custody_key_missing` as
 * moveCar does.
 */
export async function sellCar(
  ctx: CarsContext,
  car: string,
  acceptance: TransferAcceptance,
  opts: SellCarOptions
): Promise<CarSale> {
  if (!isCar(car)) throw new InvalidDidError(car);
  if (acceptance?.car !== car) {
    throw new UsageError(
      "transfer_car_mismatch",
      `the acceptance is for ${JSON.stringify(acceptance?.car)}, not ${car}: ask the buyer to accept this car's code`
    );
  }
  if (typeof opts?.erasable !== "boolean") {
    throw new PolicyError(
      "prior_era_invalid",
      `the seller's choice is erasable: true or false, not ${JSON.stringify(opts?.erasable)}`
    );
  }
  if (acceptance.to === ctx.person) {
    throw new UsageError(
      "self_transfer",
      "a person cannot sell a car to themselves (moveCar moves it between accounts)"
    );
  }

  const opening = await readOpening(ctx, car);
  const log = await ctx.directory.auditLog(car);
  const landed = landedSale(log, opening, acceptance);
  if (landed) {
    // An earlier call's sale landed (it stopped after its submit): return it, as it landed.
    const closed = erasOf(log)[acceptance.era - 1]!;
    const summaryGrant = summaryGrantTo(await summaryGrants(ctx, car), acceptance.to, closed.start) ?? null;
    return { car, era: acceptance.era, summaryGrant, priorEra: priorEraMode(landed) };
  }
  const { head, current, key } = await controlledHead(ctx, car, opening, log);
  const accepted: CustodyAcceptanceFields = {
    car,
    to: acceptance.to,
    era: current.number + 1,
    kind: "transfer",
    commitment: acceptance.commitment,
  };
  if (
    acceptance.era !== accepted.era ||
    !(await verifyCustodyAcceptance(accepted, acceptance.custodyKey, acceptance.proof))
  ) {
    throw new PolicyError(
      "custody_acceptance_invalid",
      `the acceptance is not ${acceptance.custodyKey}'s acceptance of ${car} to ${acceptance.to} for era ${accepted.era} (kind transfer)`
    );
  }
  // The transfer, its effectiveAt from the corrected clock at the time it is called.
  const transfer = (): UnsignedOperation =>
    buildCarTransfer({
      did: car,
      head: head.operation,
      prev: head.cid,
      rotationKeys: [acceptance.custodyKey],
      controlCommitment: acceptance.commitment,
      effectiveAt: custodyChangeAt(new Date(clock(ctx).getTime() + (opts.clockOffsetMs ?? 0)), current.start),
      priorEra: opts.erasable ? "erasable" : "protected",
    });
  transfer(); // its checks (the buyer's key and commitment) before anything is written
  await checkBuyer(ctx, acceptance.to);

  const grants = await summaryGrants(ctx, car);
  await revokeLeftovers(ctx, grants, current.start, acceptance.to);
  const summaryGrant =
    summaryGrantTo(grants, acceptance.to, current.start) ??
    (
      await shareCar(ctx, {
        vehicle: car,
        to: acceptance.to,
        abilities: ["summary:read"],
        purpose: SALE_SUMMARY_PURPOSE,
      })
    ).uri;
  let signed: Operation;
  try {
    // Built now, after the org host's round trips (a slow host, or a sign-in prompt for the grant,
    // can take minutes): the directory refuses an effectiveAt more than 5 minutes off its clock.
    const unsigned = transfer();
    signed = { ...unsigned, sig: await key.sign(encodeSigningPayload(unsigned)) };
  } catch (err) {
    return withdraw(ctx, summaryGrant, err);
  }
  const sold = await submitSale(ctx, car, signed, opening, acceptance, summaryGrant);
  return { car, era: accepted.era, summaryGrant, priorEra: priorEraMode(sold) };
}

/**
 * The buyer's last step: polls for the sale. Resolves with the car's entry once the verified log
 * shows the buyer's opening opens the final era (`active`; `deleted-soft` / `deleted-hard` with
 * `deletedAt` when the buyer deleted it since). Until the sale lands it throws UsageError
 * `not_yet` (the buyer's opening is for an era after the final one): call it again later. Final
 * refusals: UsageError `car_unknown` (no opening), DeactivatedError (the seller deleted the car)
 * or `car_not_controlled` (the buyer's era is another's: the seller sold to someone else, so this
 * sale can never land; also a car the person moved away, which listCars lists `moved`). For a
 * sale only: a move needs no claim. A car listCars lists `incoming` whose sale can never land
 * stays listed (no call removes its opening yet): use this call's `car_not_controlled` to label it.
 */
export async function claimCar(ctx: CarsContext, car: string): Promise<CarEntry> {
  if (!isCar(car)) throw new InvalidDidError(car);
  const opening = await readOpening(ctx, car);
  const log = await ctx.directory.auditLog(car);
  const state = logState(log, opening);
  const head = log.at(-1)!.operation;
  if (state === "active") return { did: car, finished: true, state };
  if (state === "deleted-soft" || state === "deleted-hard") {
    return {
      did: car,
      finished: true,
      state,
      ...(head.effectiveAt === undefined ? {} : { deletedAt: new Date(head.effectiveAt) }),
    };
  }
  if (head.type === "plc_tombstone") throw new DeactivatedError(car);
  const final = erasOf(log).at(-1);
  if (final !== undefined && opening.era > final.number) {
    throw new UsageError("not_yet", `the sale of ${car} to ${ctx.person} has not landed yet`);
  }
  throw new UsageError(
    "car_not_controlled",
    `era ${opening.era} of ${car} is not ${ctx.person}'s: the sale to them can no longer land`
  );
}
