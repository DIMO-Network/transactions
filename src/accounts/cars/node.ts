import { DID_RE } from "../core/encoding.js";
import {
  buildCarServiceUpdate,
  carNodeAddress,
  computeCid,
  controlCommitment,
  type ControlOpening,
  decodeRelayGrant,
  encodeRelayGrant,
  encodeSigningPayload,
  isNodeAddress,
  type Operation,
  STORAGE_SERVICE_ID,
  STORAGE_SERVICE_TYPE,
} from "../core/index.js";
import type { AuditEntry } from "../directory/client.js";
import { AccountSdkError, DidNotFoundError, HeadMovedError, InvalidDidError, UsageError } from "../errors.js";
import { OrgHostError } from "../orghost/client.js";
import { readOpening } from "./cars.js";
import type { CarsContext } from "./index.js";
import { clock, controlledHead } from "./move.js";
import { DELEGATION } from "./sharing.js";

/**
 * The three things that together send a car's data to a node, in the order connectVehicle makes
 * them and disconnectVehicle undoes them (link, address, grant). Each one alone, taken away,
 * stops new data.
 * - `grant`: the controller's grant of RELAY_ABILITY to the relay, in their private repository;
 * - `link`: the relay's own record that the car goes to that node;
 * - `address`: `dimo_storage` in the car's DID document. This one is public, for good.
 */
export type NodeStep = "grant" | "link" | "address";

/**
 * connectVehicle stopped at `step`; `cause` is why. The steps before it are done, and calling
 * again goes on from there. Nothing is sent, and at `grant` and `link` nothing is public. At
 * `address` the operation may have landed all the same (a lost answer): call again, or
 * disconnectVehicle.
 */
export class VehicleConnectError extends AccountSdkError {
  declare readonly code: "vehicle_connect_failed";
  readonly vehicle: string;
  readonly step: NodeStep;
  constructor(vehicle: string, step: NodeStep, cause: unknown) {
    super("vehicle_connect_failed", `connecting ${vehicle} stopped at the ${step}: ${why(cause)}`, { cause });
    this.name = "VehicleConnectError";
    this.vehicle = vehicle;
    this.step = step;
  }
}

/**
 * disconnectVehicle tried all three steps and some failed: `left` says which are still there, in
 * order, and `causes` why. New data has stopped if any one was undone. Call again for the rest.
 */
export class VehicleDisconnectError extends AccountSdkError {
  declare readonly code: "vehicle_disconnect_incomplete";
  readonly vehicle: string;
  readonly left: readonly NodeStep[];
  readonly causes: Readonly<Partial<Record<NodeStep, unknown>>>;
  constructor(vehicle: string, causes: Partial<Record<NodeStep, unknown>>) {
    const left = (["link", "address", "grant"] as const).filter((step) => step in causes);
    super(
      "vehicle_disconnect_incomplete",
      `disconnecting ${vehicle} left the ${left.join(", the ")}: ${left.map((s) => why(causes[s])).join("; ")}`,
      { cause: causes[left[0]!] }
    );
    this.name = "VehicleDisconnectError";
    this.vehicle = vehicle;
    this.left = left;
    this.causes = causes;
  }
}

const why = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export type ConnectVehicleArgs = {
  /** The car, a did:dimo DID the person controls. */
  vehicle: string;
  /** The relay's did:dimo DID, as its API names it. */
  relay: string;
  /** The node's address the person agreed to: `https://<hostname>`. */
  address: string;
  /**
   * Asks the relay to link the car to the node (`PUT /v1/vehicles/{tokenId}`), once the grant is
   * there; repeating it must be safe. Resolves with the address the relay answers. Whatever it
   * throws stops everything before anything is public.
   */
  link: () => Promise<{ address: string }>;
};

export type DisconnectVehicleArgs = {
  vehicle: string;
  relay: string;
  /**
   * The node's address to take away: exactly what the document holds, or it is left alone (it
   * names another node, for a reason this call doesn't know). null leaves any address.
   */
  address: string | null;
  /** Deletes the relay's link (`DELETE /v1/vehicles/{tokenId}`). Must count one already gone as deleted. */
  unlink: () => Promise<void>;
};

function assertDid(did: unknown): asserts did is string {
  if (typeof did !== "string" || !DID_RE.test(did)) throw new InvalidDidError(did as string);
}

function assertCarAndRelay(ctx: CarsContext, vehicle: string, relay: string): void {
  assertDid(vehicle);
  assertDid(relay);
  if (relay === ctx.person) throw new UsageError("self_share", "the relay is not the person themselves");
  if (relay === vehicle) throw new InvalidDidError(relay);
}

/** The key of the grant to `relay` over `vehicle`, dimocli's too: always the same, so a second run finds it. */
export function relayGrantKey(relay: string, vehicle: string): string {
  return `relay-${relay.slice("did:dimo:".length)}-${vehicle.slice("did:dimo:".length)}`;
}

/** Whether the person's stored grant already gives exactly this. */
async function hasGrant(ctx: CarsContext, relay: string, vehicle: string, key: string): Promise<boolean> {
  let stored;
  try {
    stored = await ctx.orgHost.getRecord(ctx.person, DELEGATION, key);
  } catch (err) {
    if (err instanceof OrgHostError && err.code === "tombstoned") return false; // revoked before
    throw err;
  }
  if (!stored) return false;
  try {
    const g = decodeRelayGrant(stored.record);
    return g.from === ctx.person && g.to === relay && g.vehicle === vehicle && g.validFrom <= clock(ctx);
  } catch {
    return false; // something else under our key: written over
  }
}

async function writeGrant(ctx: CarsContext, relay: string, vehicle: string): Promise<void> {
  const key = relayGrantKey(relay, vehicle);
  if (await hasGrant(ctx, relay, vehicle, key)) return;
  // A second back, to the second: with a clock a little ahead of the host's, the grant would
  // otherwise start later than the relay asks about it.
  const at = new Date(Math.floor(clock(ctx).getTime() / 1000) * 1000 - 1000);
  const body = encodeRelayGrant({ from: ctx.person, to: relay, vehicle, validFrom: at, issuedAt: at });
  const res = await ctx.orgHost.putRecord(ctx.person, DELEGATION, key, body);
  if (res.pending !== undefined) {
    throw new UsageError("write_pending", "the org host holds the grant for approval: it gives nothing yet");
  }
}

const MAX_ATTEMPTS = 3;
/** The waits for a mirror that doesn't know a car made a moment ago. */
const FRESH_CAR_BACKOFF_MS = [500, 1000, 2000, 4000];

const wait = (ctx: CarsContext, ms: number): Promise<void> =>
  (ctx.sleep ?? ((t: number) => new Promise<void>((resolve) => setTimeout(resolve, t))))(ms);

/** The car's verified log; one the directory doesn't know yet is asked for again, for a few seconds. */
async function carLog(ctx: CarsContext, vehicle: string): Promise<AuditEntry[]> {
  for (let i = 0; ; i++) {
    try {
      return await ctx.directory.auditLog(vehicle);
    } catch (err) {
      const ms = FRESH_CAR_BACKOFF_MS[i];
      if (!(err instanceof DidNotFoundError) || ms === undefined) throw err;
      await wait(ctx, ms);
    }
  }
}

/**
 * Whether the log shows that the person held the car and holds it no more. Not when it never
 * names their opening: it may only be behind a move or a sale to them.
 */
function wasTheirs(log: readonly AuditEntry[], opening: ControlOpening): boolean {
  const theirs = controlCommitment(opening);
  const held = log.map((e) => e.operation.controlCommitment === theirs);
  return held.includes(true) && !held.at(-1);
}

/**
 * Publishes `address` as the car's node (null: takes it away), signed by the car's custody key.
 * `needed` reads the head and says whether anything has to change. A lost answer counts once the
 * verified head is this operation; a head that moved is read again.
 */
async function publish(
  ctx: CarsContext,
  vehicle: string,
  address: string | null,
  needed: (now: string | null, head: Operation) => boolean
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const log = await carLog(ctx, vehicle);
    const last = log.at(-1)!;
    // A deleted or sold car has no address of the person's left: nothing to take away.
    if (!needed(carNodeAddress(last.operation), last.operation)) return;
    const opening = await readOpening(ctx, vehicle);
    // Another account holds the car now: what its document names is that account's word.
    if (address === null && wasTheirs(log, opening)) return;
    const { head, key } = await controlledHead(ctx, vehicle, opening, log);
    const { sig, ...unsigned } = head.operation;
    void sig;
    const op = buildCarServiceUpdate(unsigned, head.cid, address);
    const signed: Operation = { ...op, sig: await key.sign(encodeSigningPayload(op)) };
    try {
      await ctx.directory.submit(vehicle, signed);
      return;
    } catch (err) {
      const now = await ctx.directory.auditLog(vehicle).catch(() => undefined);
      if (now?.at(-1)?.cid === computeCid(signed)) return;
      if (err instanceof HeadMovedError && attempt < MAX_ATTEMPTS) continue;
      throw err;
    }
  }
}

/**
 * Sends a car's data to a node from now on, through DIMO's relay. Ask the person first, with the
 * address: the last step is public, and stays in the directory's history.
 *
 * 1. Checks, before anything is written: the DIDs (InvalidDidError), the address (UsageError
 *    `node_address_invalid`), and that the person controls the car now and holds its key, from its
 *    verified log (as moveCar does: UsageError `car_unknown` or `car_not_controlled`,
 *    DeactivatedError, PolicyError `custody_key_missing`).
 * 2. `grant`: RELAY_ABILITY to the relay over this one car, open-ended, never passed on, under a
 *    key of its own (relayGrantKey). One that is there already is kept.
 * 3. `link`: the caller's `link()`. An answer with another address than the person agreed to is
 *    UsageError `node_address_changed`.
 * 4. `address`: `dimo_storage` in the car's document (buildCarServiceUpdate).
 *
 * The relay sends nothing before step 4, and nothing recorded before it. A failure of 2 to 4 is
 * VehicleConnectError. Call it again after one, or after a tab closed half way: what is done is
 * found and kept. Needs scopes `read` and `write` at the org host.
 */
export async function connectVehicle(ctx: CarsContext, args: ConnectVehicleArgs): Promise<void> {
  const { vehicle, relay, address } = args;
  assertCarAndRelay(ctx, vehicle, relay);
  if (!isNodeAddress(address)) {
    throw new UsageError("node_address_invalid", `${JSON.stringify(address)} is not https://<hostname>`);
  }
  await controlledHead(ctx, vehicle, await readOpening(ctx, vehicle), await carLog(ctx, vehicle));

  let step: NodeStep = "grant";
  try {
    await writeGrant(ctx, relay, vehicle);
    step = "link";
    const linked = await args.link();
    if (linked.address !== address) {
      throw new UsageError("node_address_changed", "the relay answered with another address than the one agreed to");
    }
    step = "address";
    await publish(ctx, vehicle, address, (now, head) => {
      if (now !== address) return true;
      return head.services[STORAGE_SERVICE_ID]?.type !== STORAGE_SERVICE_TYPE;
    });
  } catch (err) {
    throw new VehicleConnectError(vehicle, step, err);
  }
}

/**
 * Stops sending a car's data to a node: the relay's link first, then the address in the car's
 * document, then the grant. A step that fails doesn't stop the next, since each one alone stops
 * new data; what is left is VehicleDisconnectError's `left`. Safe to repeat. Data the node already
 * has stays there, and so does the address in the directory's history. A car that was sold,
 * deleted or moved to another account has no address of this person's left, so only the link and
 * the grant are taken away; an address that a move carried along is the new account's to remove.
 * For that account it stays in `left` while the directory's answer is behind the move.
 */
export async function disconnectVehicle(ctx: CarsContext, args: DisconnectVehicleArgs): Promise<void> {
  const { vehicle, relay, address } = args;
  assertCarAndRelay(ctx, vehicle, relay);
  const causes: Partial<Record<NodeStep, unknown>> = {};
  const attempt = async (step: NodeStep, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      causes[step] = err;
    }
  };
  await attempt("link", args.unlink);
  if (address !== null) {
    await attempt("address", () => publish(ctx, vehicle, null, (now) => now === address));
  }
  await attempt("grant", () => ctx.orgHost.deleteRecord(ctx.person, DELEGATION, relayGrantKey(relay, vehicle)));
  if (Object.keys(causes).length > 0) throw new VehicleDisconnectError(vehicle, causes);
}
