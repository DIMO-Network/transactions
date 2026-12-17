import { isRfc3339 } from "../core/car-ops.js";
import {
  type CarDeleteMode,
  type ControlOpening,
  DELETE_SERVICE_ID,
  DELETE_SERVICE_TYPE,
  PRIOR_ERA_SERVICE_ID,
  PRIOR_ERA_SERVICE_TYPE,
  type PriorEraMode,
  rfc3339Seconds,
  type UnsignedOperation,
  verifyControlOpening,
} from "../core/index.js";
import type { AuditEntry } from "../directory/client.js";
import type { CarState } from "./cars.js";

/**
 * What opened a control era: the genesis, the controller's own dimo_revoke_since, or a
 * dimo_transfer, protected or erasable by its prior-era marker (priorEraMode). A dimo_move opens
 * no era, so the era it re-commits keeps its opener.
 */
export type EraOpener = "genesis" | "revoke_since" | "protected_transfer" | "erasable_transfer";

/**
 * One control era as the verified log makes it (did-directory's ResolveControlState). `commitment`
 * is the era's latest: a dimo_move replaces it.
 */
export type LogEra = { number: number; commitment: string; start: string | null; openedBy: EraOpener };

/** A time resolution reads: one Go's time.Parse(time.RFC3339) parses (did-directory's parseTimestamp). */
const parses = (t: string | undefined): t is string => isRfc3339(t);

/**
 * The eras of a verified car log, as did-directory resolves them: the genesis commitment opens era
 * 0; each dimo_transfer or dimo_revoke_since starts the next at its effectiveAt with its own
 * commitment; a dimo_move replaces the current era's commitment and nothing else (its time is not
 * used). A plc_operation on a car keeps the commitment (the directory refuses any other), and
 * nothing after the tombstone counts. A transfer, revoke_since or move without a commitment, or
 * whose effectiveAt (or revokeSince) does not parse as Go's RFC 3339, is skipped, as resolution
 * skips it (did-directory 3573583 for the move).
 */
export function erasOf(log: readonly AuditEntry[]): LogEra[] {
  const eras: LogEra[] = [];
  let deactivated = false;
  for (const { operation: op } of log) {
    const cur = deactivated ? undefined : eras.at(-1);
    switch (op.type) {
      case "plc_operation":
        if (op.prev === null && op.controlCommitment !== undefined) {
          eras.push({ number: 0, commitment: op.controlCommitment, start: null, openedBy: "genesis" });
        }
        break;
      case "dimo_transfer":
      case "dimo_revoke_since": {
        const revoke = op.type === "dimo_revoke_since";
        if (!cur || op.controlCommitment === undefined || !parses(op.effectiveAt)) break;
        if (revoke && !parses(op.revokeSince)) break;
        const openedBy: EraOpener = revoke
          ? "revoke_since"
          : priorEraMode(op) === "erasable"
            ? "erasable_transfer"
            : "protected_transfer";
        eras.push({ number: cur.number + 1, commitment: op.controlCommitment, start: op.effectiveAt, openedBy });
        break;
      }
      case "dimo_move":
        if (cur && op.controlCommitment !== undefined && parses(op.effectiveAt)) cur.commitment = op.controlCommitment;
        break;
      case "plc_tombstone":
        deactivated = true;
        break;
    }
  }
  return eras;
}

/**
 * The seller's choice a dimo_transfer records, read as the directory resolves it: erasable only
 * for the prior-era marker as the transfer's only service, its id, type and endpoint "erasable"
 * byte for byte; a transfer without it, with the protected marker or with a marker in any other
 * shape, and every other operation, is protected.
 */
export function priorEraMode(op: UnsignedOperation): PriorEraMode {
  if (op.type !== "dimo_transfer" || Object.keys(op.services).length !== 1) return "protected";
  const marker = Object.hasOwn(op.services, PRIOR_ERA_SERVICE_ID) ? op.services[PRIOR_ERA_SERVICE_ID] : undefined;
  return marker?.type === PRIOR_ERA_SERVICE_TYPE && marker.endpoint === "erasable" ? "erasable" : "protected";
}

/**
 * The earliest era (its number: eras are numbered from 0) that a hard delete closing the final
 * era covers, as did-directory walks it: back from the final era while the era was opened by the
 * controller's own revoke_since or by an erasable transfer, stopping at the genesis era or at one a
 * protected transfer opened. The deleted history starts at that era's start (State.HardDeletedFrom),
 * or covers everything when it is era 0. 0 for no eras.
 */
export function hardDeleteReach(eras: readonly LogEra[]): number {
  let k = eras.length - 1;
  while (k > 0 && (eras[k]!.openedBy === "revoke_since" || eras[k]!.openedBy === "erasable_transfer")) k--;
  return Math.max(k, 0);
}

/**
 * Whether a hard delete closing the final era of `eras` covers era `n` (did-directory's
 * State.EraHardDeleted, on the log's own eras): an era at or after hardDeleteReach, and an era
 * number `eras` does not hold, whatever the walk says. Nothing can show such an era lies before
 * the deleted history, so the answer fails safe, as the directory's and dq's do.
 */
export function hardDeleteCovers(eras: readonly LogEra[], n: number): boolean {
  if (eras[n]?.number !== n) return true;
  return n >= hardDeleteReach(eras);
}

/**
 * The mode a car's tombstone deleted it with: hard only for the marker exactly as the directory
 * resolves it (the only service, its id, type and endpoint "hard"); anything else is soft.
 */
export function tombstoneMode(op: UnsignedOperation): CarDeleteMode {
  const marker = Object.hasOwn(op.services, DELETE_SERVICE_ID) ? op.services[DELETE_SERVICE_ID] : undefined;
  return Object.keys(op.services).length === 1 && marker?.type === DELETE_SERVICE_TYPE && marker.endpoint === "hard"
    ? "hard"
    : "soft";
}

/** The first whole second (ms since the epoch) at or after an RFC 3339 time: any fraction, however small, rounds up. */
export function ceilSecond(time: string): number {
  const whole = Math.floor(Date.parse(time) / 1000) * 1000;
  const fraction = /T\d{2}:\d{2}:\d{2}\.(\d+)/.exec(time)?.[1];
  return fraction !== undefined && /[1-9]/.test(fraction) ? whole + 1000 : whole;
}

/**
 * A dimo_move's or dimo_transfer's effectiveAt, RFC 3339 to the second: `now` (a clock corrected to
 * the servers'), the fraction dropped, but never before one second past the current era's start
 * rounded up to a whole second, since the directory refuses one that is not strictly after it (an
 * era a sale started a moment ahead of the clock). `eraStart` is null for the genesis era.
 */
export function custodyChangeAt(now: Date, eraStart: string | null): string {
  const t = Math.floor(now.getTime() / 1000) * 1000;
  return rfc3339Seconds(new Date(eraStart === null ? t : Math.max(t, ceilSecond(eraStart) + 1000)));
}

/**
 * The car's state for the holder of `opening`, from its verified log (not the directory's
 * unverified /control): deleted (by the tombstone's marker) or active when the opening opens the
 * final era, sold when it does not. A car the holder moved to another account of theirs reads
 * sold here too (previewCarDelete's state, claimCar's car_not_controlled, the deleteAccount gate);
 * listCars tells it apart as `moved`.
 */
export function logState(log: readonly AuditEntry[], opening: ControlOpening | null): CarState {
  const final = erasOf(log).at(-1);
  if (!final || opening === null || !verifyControlOpening(final.commitment, opening)) return "sold";
  const head = log.at(-1)!.operation;
  if (head.type !== "plc_tombstone") return "active";
  return tombstoneMode(head) === "hard" ? "deleted-hard" : "deleted-soft";
}
