import {
  type CarDeleteMode,
  type ControlOpening,
  DELETE_SERVICE_ID,
  DELETE_SERVICE_TYPE,
  type UnsignedOperation,
  verifyControlOpening,
} from "../core/index.js";
import type { AuditEntry } from "../directory/client.js";
import type { CarState } from "./cars.js";

/** One control era as the verified log makes it (did-directory's ResolveControlState). */
export type LogEra = { number: number; commitment: string; start: string | null };

/**
 * The eras of a verified car log: the genesis commitment opens era 0, and each dimo_transfer or
 * dimo_revoke_since starts the next at its effectiveAt with its own commitment. A plc_operation
 * on a car keeps the commitment (the directory refuses any other).
 */
export function erasOf(log: readonly AuditEntry[]): LogEra[] {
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
 * The car's state for the holder of `opening`, from its verified log (not the directory's
 * unverified /control): deleted (by the tombstone's marker) or active when the opening opens the
 * final era, sold when it does not.
 */
export function logState(log: readonly AuditEntry[], opening: ControlOpening | null): CarState {
  const final = erasOf(log).at(-1);
  if (!final || opening === null || !verifyControlOpening(final.commitment, opening)) return "sold";
  const head = log.at(-1)!.operation;
  if (head.type !== "plc_tombstone") return "active";
  return tombstoneMode(head) === "hard" ? "deleted-hard" : "deleted-soft";
}
