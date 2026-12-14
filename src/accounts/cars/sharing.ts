import { DID_RE } from "../core/encoding.js";
import { type CarGrant, decodeCarGrant, encodeCarGrant, READ_ABILITIES, type ReadAbility } from "../core/index.js";
import { DidNotFoundError, UsageError } from "../errors.js";
import type { AccessEntry } from "../orghost/client.js";
import { logState } from "./car-log.js";
import { openingOf, VEHICLE_CONTROL } from "./cars.js";
import type { CarsContext } from "./index.js";

/** The collection of a person's grants. */
export const DELEGATION = "network.dimo.delegation";

/**
 * The purpose of the summary grant sellCar makes. moveCar leaves grants with it where they are:
 * a sale's grant belongs to that sale, never to the account that controls the car now.
 */
export const SALE_SUMMARY_PURPOSE = "sale-summary";

export type ShareCarArgs = {
  vehicle: string;
  to: string;
  abilities: ReadAbility[];
  validTo?: Date;
  clients?: string[];
  purpose?: string;
};

const now = (ctx: CarsContext): Date => (ctx.now ?? (() => new Date()))();

function did(what: string, v: unknown): string {
  if (typeof v !== "string" || !v.startsWith("did:") || v.length <= 4) {
    throw new UsageError("did_invalid", `${what} must be a DID, got ${JSON.stringify(v)}`);
  }
  return v;
}

/**
 * Grants `to` read access to one car. Everything is checked before anything is encoded or written:
 * `to`, `vehicle` and each client must be DIDs, `to` is not the person (`self_share`), no client may be `to` (`client_is_grantee`: the
 * grantee exchanging the grant is the caller, never a client), `abilities` a non-empty list of READ_ABILITIES
 * (a live ability such as `command:lock` is refused), and `validTo` a valid Date after now. Repeated abilities are sent once, in first-seen order.
 * Validity starts a minute before now; the purpose defaults to "login". Then a `did:dimo` vehicle is
 * checked on its verified audit log (never the unverified /control): one the log ends in a tombstone
 * (deleted, soft or hard) is refused (`car_deleted`), and one whose current, final era the person's
 * opening does not open (sold, or no opening of theirs) is refused (`car_not_controlled`), before anything is
 * written. A DID the directory does not know (yet) is not refused here. The record is created with `createRecord` (the host picks its key); `pending` is true when
 * the host parked the write.
 */
export async function shareCar(ctx: CarsContext, args: ShareCarArgs): Promise<{ uri: string; pending: boolean }> {
  did("to", args.to);
  did("vehicle", args.vehicle);
  if (args.to === ctx.person) throw new UsageError("self_share", "a person cannot share a car with themselves");
  for (const c of args.clients ?? []) did("a client", c);
  if (args.clients?.includes(args.to)) {
    // The grantee is the caller when it exchanges the grant, and dauth refuses a client
    // assertion naming the caller: such a grant could never be used.
    throw new UsageError("client_is_grantee", "clients must not include the grantee (to)");
  }
  if (!Array.isArray(args.abilities) || args.abilities.length === 0) {
    throw new UsageError("abilities_empty", "a grant needs at least one ability");
  }
  for (const a of args.abilities) {
    if (!(READ_ABILITIES as readonly unknown[]).includes(a)) {
      throw new UsageError("ability_not_grantable", `ability ${JSON.stringify(a)} cannot be granted`);
    }
  }
  const at = now(ctx);
  if (args.validTo !== undefined) {
    if (!(args.validTo instanceof Date) || Number.isNaN(args.validTo.getTime()) || args.validTo <= at) {
      throw new UsageError("validity_invalid", "validTo must be a valid Date after now");
    }
  }
  if (args.purpose !== undefined && (typeof args.purpose !== "string" || args.purpose === "")) {
    throw new UsageError("validity_invalid", "purpose must be a non-empty string when given");
  }

  if (DID_RE.test(args.vehicle)) {
    let log;
    try {
      log = await ctx.directory.auditLog(args.vehicle);
    } catch (err) {
      if (!(err instanceof DidNotFoundError)) throw err;
    }
    if (log) {
      if (log.at(-1)!.operation.type === "plc_tombstone") {
        throw new UsageError("car_deleted", `${args.vehicle} is deleted: it cannot be shared`);
      }
      const rec = await ctx.orgHost.getRecord(ctx.person, VEHICLE_CONTROL, args.vehicle);
      if (logState(log, rec ? openingOf(ctx.person, rec.record) : null) !== "active") {
        throw new UsageError(
          "car_not_controlled",
          `${ctx.person} does not control ${args.vehicle} now: it cannot be shared`
        );
      }
    }
  }

  const grant: CarGrant = {
    from: ctx.person,
    to: args.to,
    vehicle: args.vehicle,
    abilities: [...new Set(args.abilities)],
    validFrom: new Date(at.getTime() - 60_000),
    purpose: args.purpose ?? "login",
    issuedAt: at,
    ...(args.validTo ? { validTo: args.validTo } : {}),
    ...(args.clients && args.clients.length > 0 ? { clients: [...args.clients] } : {}),
  };
  // No uid: the host picks the record key and stamps the policy's uid with the record's URI.
  const body = encodeCarGrant(grant);
  const res = await ctx.orgHost.createRecord(ctx.person, DELEGATION, body);
  return { uri: res.uri, pending: res.pending !== undefined };
}

const AT_URI = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/;

/** Deletes one of the person's grants. A URI of another repository or collection is refused. */
export async function revokeShare(ctx: CarsContext, uri: string): Promise<void> {
  const m = AT_URI.exec(uri);
  if (!m || m[2] !== DELEGATION) throw new UsageError("uri_invalid", `${JSON.stringify(uri)} is not a grant URI`);
  if (m[1] !== ctx.person) throw new UsageError("uri_foreign", "that grant is in another repository");
  await ctx.orgHost.deleteRecord(ctx.person, DELEGATION, m[3]!);
}

/** The person's grants. A record this SDK cannot represent (written elsewhere) is skipped. */
export async function listShares(ctx: CarsContext): Promise<(CarGrant & { uri: string })[]> {
  const out: (CarGrant & { uri: string })[] = [];
  for (const r of await ctx.orgHost.listRecords(ctx.person, DELEGATION)) {
    try {
      out.push({ ...decodeCarGrant(r.record), uri: r.uri });
    } catch {
      /* not a grant this SDK writes */
    }
  }
  return out;
}

/** Who can reach `vehicle` now, from the org host. */
export function carAccess(ctx: CarsContext, vehicle: string): Promise<AccessEntry[]> {
  return ctx.orgHost.vehicleAccess(ctx.person, vehicle);
}
