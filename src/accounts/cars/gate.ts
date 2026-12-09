import { DID_RE } from "../core/encoding.js";
import { ethAddressFromDidKey } from "../core/index.js";
import { type ActiveCarReason, DidNotFoundError } from "../errors.js";
import { OrgHostError } from "../orghost/client.js";
import { logState } from "./car-log.js";
import { openingOf, VEHICLE_CONTROL } from "./cars.js";
import type { CarsContext } from "./index.js";

/** What the account-delete gate reads: the person's `vehicleControl` records, and each car's verified log. */
export type CarsGateContext = Pick<CarsContext, "person" | "directory" | "orgHost">;

/** The lowercase Ethereum address of a secp256k1 did:key; "" for any other key. */
function addressOf(didKey: string): string {
  try {
    return ethAddressFromDidKey(didKey).toLowerCase();
  } catch {
    return "";
  }
}

/**
 * The cars that must stop the person's account (and its Turnkey sub-org) from being deleted, by
 * DID, each with why. Every car of the person's `vehicleControl` records is read from its
 * verified audit log, never from /control, which a mirror could misreport. A car that is not
 * deleted blocks when:
 * - `controls`: the person's opening opens its final era;
 * - `holds_custody`: its head's rotation key is an Ethereum account of the sub-org (`custody`
 *   lists those addresses, lowercase; it is called only when a car needs it), because deleting
 *   the sub-org destroys that key: a sale that never rotated custody to the buyer, or the
 *   person's own revoke_since whose opening their record does not hold;
 * - `unconfirmed`: the directory does not know the DID (yet: a mirror lags a fresh car by a few
 *   seconds), so nothing proves it is not live.
 * Records whose key is not a did:dimo DID are not cars of the directory and are skipped.
 * `repository` is whether the person's verified log ever named `dimo_org_host`; without it, the
 * host's 404 for the person (never registered) means no cars.
 */
export async function blockingCars(
  ctx: CarsGateContext,
  custody: () => Promise<ReadonlySet<string>>,
  opts: { repository: boolean }
): Promise<Record<string, ActiveCarReason>> {
  let records;
  try {
    records = await ctx.orgHost.listRecords(ctx.person, VEHICLE_CONTROL);
  } catch (err) {
    if (!opts.repository && err instanceof OrgHostError && err.status === 404) return {};
    throw err;
  }
  let held: Promise<ReadonlySet<string>> | undefined;
  const reasons = await Promise.all(
    records.map(async (r): Promise<ActiveCarReason | undefined> => {
      if (!DID_RE.test(r.rkey)) return undefined;
      let log;
      try {
        log = await ctx.directory.auditLog(r.rkey);
      } catch (err) {
        if (err instanceof DidNotFoundError) return "unconfirmed";
        throw err;
      }
      const head = log.at(-1)!.operation;
      if (head.type === "plc_tombstone") return undefined;
      if (logState(log, openingOf(ctx.person, r.record)) === "active") return "controls";
      const addresses = await (held ??= custody());
      return head.rotationKeys.some((k) => addresses.has(addressOf(k))) ? "holds_custody" : undefined;
    })
  );
  const out: Record<string, ActiveCarReason> = {};
  records.forEach((r, i) => {
    const reason = reasons[i];
    if (reason !== undefined) out[r.rkey] = reason;
  });
  return out;
}
