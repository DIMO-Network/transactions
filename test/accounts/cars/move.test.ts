import { utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import {
  acceptTransfer,
  addCar,
  CarMoveIncompleteError,
  claimCar,
  DELEGATION,
  deleteCar,
  listCars,
  listShares,
  moveCar,
  SALE_SUMMARY_PURPOSE,
  sellCar,
  shareCar,
  type ShareCarArgs,
  startTransfer,
  VEHICLE_CONTROL,
} from "../../../src/accounts/cars/index.js";
import {
  computeCid,
  controlCommitment,
  type ControlOpening,
  custodyAcceptanceText,
  encodeCarGrant,
  type Operation,
} from "../../../src/accounts/core/index.js";
import {
  DeactivatedError,
  InvalidDidError,
  NetworkError,
  PolicyError,
  UsageError,
} from "../../../src/accounts/errors.js";
import type { CarCustody } from "../../../src/accounts/signers/turnkey-custody.js";
import { k1Signer, vector, VECTOR_CAR_SALT } from "../helpers.js";
import {
  account,
  BUYER,
  type Events,
  fakeCustody,
  fakeDirectory,
  freshPersonLog,
  GRANTEE,
  NOW,
  PERSON,
  VECTOR_CAR,
  vectorCarCtx,
} from "./fakes.js";

/** The owner's other account (genesis-wallet-k1-signing-alias), and a third account. */
const OTHER = vector("genesis-wallet-k1-signing-alias").did;
const THIRD = "did:dimo:dddddddddddddddddddddddd";
const SECOND_GRANTEE = "did:dimo:ffffffffffffffffffffffff";
const APP = "did:dimo:eeeeeeeeeeeeeeeeeeeeeeee";
const DELEGATION_EVENTS = (events: Events) => events.filter((e) => e.endsWith("network.dimo.delegation"));

/** Account A (PERSON) with a car it added, and account B (OTHER), on one directory. */
async function twoAccounts() {
  const events: Events = [];
  const directory = fakeDirectory(events, freshPersonLog());
  const a = account(PERSON, directory, events, 0x2000);
  const b = account(OTHER, directory, events, 0x3000);
  const { did: car } = await addCar(a.ctx);
  events.length = 0;
  return { events, directory, a, b, car };
}

const shares = (car: string): ShareCarArgs[] => [
  {
    vehicle: car,
    to: GRANTEE,
    abilities: ["telemetry:read", "events:read"],
    clients: [APP],
    purpose: "insurance",
    validTo: new Date(NOW.getTime() + 86_400_000),
  },
  { vehicle: car, to: SECOND_GRANTEE, abilities: ["telemetry:read"] },
];

/** A grant as the grantee sees it, without what the issuer stamps (uri, issuer, times). */
const terms = (g: {
  to: string;
  vehicle: string;
  abilities: string[];
  purpose?: string;
  clients?: string[];
  validTo?: Date;
}) => ({
  to: g.to,
  vehicle: g.vehicle,
  abilities: g.abilities,
  purpose: g.purpose,
  clients: g.clients,
  validTo: g.validTo,
});

describe("moveCar", () => {
  it("moveCar keeps the era and history", async () => {
    const { directory, a, b, car } = await twoAccounts();
    const genesis = directory.logs.get(car)![0]!;

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 0, revoked: 0, dropped: [] });

    const log = directory.logs.get(car)!;
    expect(log).toHaveLength(2);
    const move = log[1]!;
    const newKey = b.keys.made[0]!;
    expect(b.keys.made).toHaveLength(1);
    // A dimo_move from the genesis, handing custody to B's new key; A's custody key signed it
    // (the fake directory checks the signature against the genesis's rotation key).
    expect(move).toMatchObject({
      type: "dimo_move",
      rotationKeys: [newKey.didKey],
      services: {},
      effectiveAt: "2026-11-30T12:00:00Z",
      prev: computeCid(genesis),
    });
    // B's opening is of the same era, under B, and the move commits to it.
    const opening = b.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;
    expect(opening).toMatchObject({ controller: OTHER, era: 0 });
    expect(move.controlCommitment).toBe(controlCommitment(opening));
    // B's new key accepted exactly this move (acceptance v2, kind move).
    expect(newKey.sign).toHaveBeenCalledWith(
      utf8ToBytes(custodyAcceptanceText({ car, to: OTHER, era: 0, kind: "move", commitment: move.controlCommitment! }))
    );
    // No new era: era 0, from the genesis (start null), so the whole history stays with it.
    expect((await directory.control(car))!.eras).toEqual([
      { number: 0, start: null, end: null, controlCommitment: move.controlCommitment },
    ]);
    // A's opening is untouched; B now controls the car and A no longer does.
    expect(a.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record).toMatchObject({ controller: PERSON, era: 0 });
    await expect(shareCar(b.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] })).resolves.toMatchObject({
      pending: false,
    });
    await expect(shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] })).rejects.toMatchObject({
      code: "car_not_controlled",
    });
  });

  it("moveCar reissues shares and revokes the old ones", async () => {
    const { a, b, car, events } = await twoAccounts();
    for (const s of shares(car)) await shareCar(a.ctx, s);
    const otherCar = await shareCar(a.ctx, {
      vehicle: "did:dimo:bbbbbbbbbbbbbbbbbbbbbbbb",
      to: GRANTEE,
      abilities: ["telemetry:read"],
    });
    events.length = 0;

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });

    // B holds the same grants, issued by B; the purpose defaults to "login" as shareCar's does.
    const reissued = await listShares(b.ctx);
    expect(reissued.map((g) => g.from)).toEqual([OTHER, OTHER]);
    expect(reissued.map(terms)).toEqual([
      terms(shares(car)[0]! as Parameters<typeof terms>[0]),
      { ...terms(shares(car)[1]! as Parameters<typeof terms>[0]), purpose: "login" },
    ]);
    // A's grants of the car are gone; its grant of another car is untouched.
    expect((await listShares(a.ctx)).map((g) => g.uri)).toEqual([otherCar.uri]);
    // Each grant is re-issued before the old one is revoked.
    expect(DELEGATION_EVENTS(events)).toEqual([
      "create network.dimo.delegation",
      "delete network.dimo.delegation",
      "create network.dimo.delegation",
      "delete network.dimo.delegation",
    ]);
  });

  it("an expired grant, or one to the account the car moves to, is revoked and not re-issued", async () => {
    const { a, b, car } = await twoAccounts();
    a.ctx.now = () => new Date(NOW.getTime() - 7_200_000);
    await shareCar(a.ctx, {
      vehicle: car,
      to: GRANTEE,
      abilities: ["telemetry:read"],
      validTo: new Date(NOW.getTime() - 1),
    });
    a.ctx.now = () => NOW;
    await shareCar(a.ctx, { vehicle: car, to: OTHER, abilities: ["telemetry:read"] });

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 0, revoked: 2, dropped: [] });
    expect(await listShares(b.ctx)).toEqual([]);
    expect(await listShares(a.ctx)).toEqual([]);
  });

  it("two identical grants of the old account become one", async () => {
    const { a, b, car } = await twoAccounts();
    const s = shares(car)[1]!;
    await shareCar(a.ctx, s);
    await shareCar(a.ctx, { ...s, abilities: [...s.abilities] });

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });
    expect(await listShares(b.ctx)).toHaveLength(1);
    expect(await listShares(a.ctx)).toEqual([]);
  });

  it("two grants to one grantee that differ only in validTo are both re-issued, and a resume duplicates neither", async () => {
    const { a, b, car } = await twoAccounts();
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    // The expiring grant is listed first: matched loosely, the open-ended one would be dropped.
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"], validTo: tomorrow });
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] });
    a.orgHost.deleteRecord.mockRejectedValueOnce(new Error("org host down"));

    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toBeInstanceOf(CarMoveIncompleteError);
    expect(await listShares(b.ctx)).toHaveLength(1);
    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });

    const held = await listShares(b.ctx);
    expect(held.map((g) => g.validTo)).toEqual([tomorrow, undefined]);
    expect(held.every((g) => g.to === GRANTEE && g.from === OTHER)).toBe(true);
    expect(await listShares(a.ctx)).toEqual([]);
  });

  it("two grants to one grantee that differ only in clients are both re-issued", async () => {
    const { a, b, car } = await twoAccounts();
    const APP2 = "did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa";
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"], clients: [APP] });
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"], clients: [APP2] });

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });
    expect((await listShares(b.ctx)).map((g) => g.clients)).toEqual([[APP], [APP2]]);
    expect(await listShares(a.ctx)).toEqual([]);
  });

  it("a lost answer: the submit applied, its response did not arrive; moveCar sees its move at the head and finishes", async () => {
    const { a, b, car, directory } = await twoAccounts();
    for (const s of shares(car)) await shareCar(a.ctx, s);
    const real = directory.submit.getMockImplementation()!;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      await real(did, op);
      throw new NetworkError("directory", new TypeError("connection reset"));
    });

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });
    expect(directory.logs.get(car)!.filter((op) => op.type === "dimo_move")).toHaveLength(1);
    expect(await listShares(b.ctx)).toHaveLength(2);
    expect(await listShares(a.ctx)).toEqual([]);
  });

  it("moveCar resumes after a dropped submit (no duplicates)", async () => {
    const { a, b, car, directory } = await twoAccounts();
    for (const s of shares(car)) await shareCar(a.ctx, s);
    // The submit lands, then the connection drops: neither its answer nor the next read arrives.
    const realSubmit = directory.submit.getMockImplementation()!;
    const realAudit = directory.auditLog.getMockImplementation()!;
    let down = false;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      await realSubmit(did, op);
      down = true;
      throw new NetworkError("directory", new TypeError("connection reset"));
    });
    directory.auditLog.mockImplementation(async (did: string) => {
      if (down) throw new NetworkError("directory", new TypeError("connection reset"));
      return realAudit(did);
    });

    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toBeInstanceOf(NetworkError);
    expect(directory.logs.get(car)!.at(-1)!.type).toBe("dimo_move");
    expect(await listShares(b.ctx)).toEqual([]);
    expect(await listShares(a.ctx)).toHaveLength(2);

    down = false;
    directory.submit.mockClear();
    const signs = a.keys.made[0]!.sign.mock.calls.length;
    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });
    // Nothing is signed or submitted again, and B makes no second key.
    expect(directory.submit).not.toHaveBeenCalled();
    expect(a.keys.made[0]!.sign.mock.calls.length).toBe(signs);
    expect(b.keys.made).toHaveLength(1);
    expect(directory.logs.get(car)!.filter((op) => op.type === "dimo_move")).toHaveLength(1);
    expect((await listShares(b.ctx)).map((g) => g.to)).toEqual([GRANTEE, SECOND_GRANTEE]);
    expect(await listShares(a.ctx)).toEqual([]);

    // Once finished, another run finds nothing to do.
    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 0, revoked: 0, dropped: [] });
    expect(await listShares(b.ctx)).toHaveLength(2);
  });

  it("moveCar resumes after stopping between a re-issue and its revoke: no duplicate grant, nothing left unrevoked", async () => {
    const { a, b, car } = await twoAccounts();
    for (const s of shares(car)) await shareCar(a.ctx, s);
    const down = new Error("org host down");
    a.orgHost.deleteRecord.mockRejectedValueOnce(down);

    // The move landed, so the failure says so, with what is left: the typed error, never the raw one.
    const err = await moveCar(a.ctx, b.ctx, car).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarMoveIncompleteError);
    expect(err).toMatchObject({
      name: "CarMoveIncompleteError",
      code: "car_move_incomplete",
      car,
      from: PERSON,
      to: OTHER,
      era: 0,
      reissued: 1,
      revoked: 0,
      remaining: 2,
      dropped: [],
      cause: down,
    });
    expect((err as Error).message).toMatch(/moved.*org host down/);
    expect(await listShares(b.ctx)).toHaveLength(1);
    expect(await listShares(a.ctx)).toHaveLength(2);

    b.orgHost.createRecord.mockClear();
    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 2, revoked: 2, dropped: [] });
    expect(b.orgHost.createRecord).toHaveBeenCalledTimes(1); // only the grant not yet re-issued
    expect((await listShares(b.ctx)).map((g) => g.to)).toEqual([GRANTEE, SECOND_GRANTEE]);
    expect(await listShares(a.ctx)).toEqual([]);
  });

  it("a lagging read right after the submit: moveCar waits and re-reads, then carries the grants", async () => {
    // The review's reproduction: the read after a landed move is served by a lagging replica.
    const { a, b, car, directory } = await twoAccounts();
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] });
    const realSubmit = directory.submit.getMockImplementation()!;
    const realAudit = directory.auditLog.getMockImplementation()!;
    let stale: Awaited<ReturnType<typeof realAudit>> | undefined;
    let lagging = 0;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      stale = await realAudit(did); // the log before the move
      const r = await realSubmit(did, op);
      lagging = 1; // the next read is served by a lagging replica
      return r;
    });
    directory.auditLog.mockImplementation(async (did: string) => {
      if (lagging > 0 && stale) {
        lagging--;
        return stale;
      }
      return realAudit(did);
    });

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 1, revoked: 1, dropped: [] });
    expect(a.sleep.mock.calls).toEqual([[250]]);
    expect(await listShares(a.ctx)).toEqual([]);
    expect((await listShares(b.ctx)).map((g) => g.to)).toEqual([GRANTEE]);
  });

  /** Every read after A's submit is served from before the move. */
  function lagAfterSubmit(directory: Awaited<ReturnType<typeof twoAccounts>>["directory"]) {
    const realSubmit = directory.submit.getMockImplementation()!;
    const realAudit = directory.auditLog.getMockImplementation()!;
    const lag = { stale: undefined as Awaited<ReturnType<typeof realAudit>> | undefined, on: false };
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      lag.stale = await realAudit(did);
      const r = await realSubmit(did, op);
      lag.on = true;
      return r;
    });
    directory.auditLog.mockImplementation(async (did: string) => (lag.on && lag.stale ? lag.stale : realAudit(did)));
    return lag;
  }

  it("a read that keeps lagging: the wait is bounded (under 10 s), then CarMoveIncompleteError; a re-run finishes", async () => {
    const { a, b, car, directory } = await twoAccounts();
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] });
    const lag = lagAfterSubmit(directory);
    directory.auditLog.mockClear();

    const err = await moveCar(a.ctx, b.ctx, car).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarMoveIncompleteError);
    expect(err).toMatchObject({ car, from: PERSON, to: OTHER, era: 0, reissued: 0, revoked: 0, remaining: null });
    expect((err as Error).cause).toBeUndefined();
    expect((err as Error).message).toMatch(/does not show the move yet/);
    const waits = a.sleep.mock.calls.map(([ms]) => ms);
    expect(waits).toEqual([250, 500, 1000, 2000, 4000]);
    expect(waits.reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(10_000);
    expect(directory.auditLog).toHaveBeenCalledTimes(1 + waits.length + 1); // moveCar's own read, then one per wait and the first
    expect(directory.logs.get(car)!.at(-1)!.type).toBe("dimo_move");
    expect(await listShares(a.ctx)).toHaveLength(1); // nothing revoked

    lag.on = false;
    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 1, revoked: 1, dropped: [] });
  });

  it("the wait stops at 10 s on the clock, however slow each read is", async () => {
    const { a, b, car, directory } = await twoAccounts();
    lagAfterSubmit(directory);
    let t = NOW.getTime();
    a.ctx.now = () => new Date(t);
    a.sleep.mockImplementation(async (ms: number) => {
      t += ms + 2000; // each read takes 2 s more
    });

    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toBeInstanceOf(CarMoveIncompleteError);
    expect(a.sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500, 1000, 2000]);
    expect(t - NOW.getTime()).toBeLessThanOrEqual(12_000);
  });

  it("a later read that lags inside a re-issue is not a refusal: CarMoveIncompleteError, the old grant kept", async () => {
    const { a, b, car, directory } = await twoAccounts();
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] });
    const before = await directory.auditLog(car);
    const realAudit = directory.auditLog.getMockImplementation()!;
    // The car's log is read by moveCar, then by the wait after the submit, then by B's re-issue
    // (shareCar): that third read lags.
    let reads = 0;
    directory.auditLog.mockImplementation(async (did: string) =>
      did === car && ++reads === 3 ? before : realAudit(did)
    );

    const err = await moveCar(a.ctx, b.ctx, car).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarMoveIncompleteError);
    expect(err).toMatchObject({ reissued: 0, revoked: 0, remaining: 1, dropped: [] });
    expect((err as CarMoveIncompleteError).cause).toMatchObject({ code: "car_not_controlled" });
    expect(await listShares(a.ctx)).toHaveLength(1);
    expect(await listShares(b.ctx)).toEqual([]);

    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 0, reissued: 1, revoked: 1, dropped: [] });
  });

  it("a grant shareCar refuses for good is revoked without re-issue, reported as dropped, and never blocks the rest", async () => {
    const { a, b, car } = await twoAccounts();
    // A grant written elsewhere: its clients include its grantee, which shareCar refuses.
    const { uri: bad } = await a.orgHost.createRecord(
      PERSON,
      DELEGATION,
      encodeCarGrant({
        from: PERSON,
        to: GRANTEE,
        vehicle: car,
        abilities: ["telemetry:read"],
        validFrom: new Date(NOW.getTime() - 60_000),
        purpose: "login",
        issuedAt: NOW,
        clients: [GRANTEE],
      })
    );
    await shareCar(a.ctx, { vehicle: car, to: SECOND_GRANTEE, abilities: ["telemetry:read"] });
    expect(await listShares(a.ctx)).toHaveLength(2);

    const moved = await moveCar(a.ctx, b.ctx, car);
    expect(moved).toEqual({
      car,
      era: 0,
      reissued: 1,
      revoked: 2,
      dropped: [
        {
          uri: bad,
          to: GRANTEE,
          abilities: ["telemetry:read"],
          code: "client_is_grantee",
          message: expect.stringMatching(/clients/),
        },
      ],
    });
    expect(await listShares(a.ctx)).toEqual([]);
    expect((await listShares(b.ctx)).map((g) => g.to)).toEqual([SECOND_GRANTEE]);
  });

  it("a resume after the new account deleted the car drops every grant (car_deleted) and revokes them all", async () => {
    const { a, b, car } = await twoAccounts();
    for (const s of shares(car)) await shareCar(a.ctx, s);
    a.orgHost.listRecords.mockRejectedValueOnce(new Error("org host down"));
    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toBeInstanceOf(CarMoveIncompleteError);
    await deleteCar(b.ctx, { car, mode: "soft" });

    const moved = await moveCar(a.ctx, b.ctx, car);
    expect(moved).toMatchObject({ car, era: 0, reissued: 0, revoked: 2 });
    expect(moved.dropped.map((d) => [d.to, d.code])).toEqual([
      [GRANTEE, "car_deleted"],
      [SECOND_GRANTEE, "car_deleted"],
    ]);
    expect(await listShares(a.ctx)).toEqual([]);
    expect(await listShares(b.ctx)).toEqual([]);
  });

  it("sale-summary grants stay where they are: a buy-back, then a move; the past buyer keeps theirs", async () => {
    // The review's reproduction: A sells to X, X sells it back, A moves it to B.
    const { a, b, car, directory, events } = await twoAccounts();
    const x = account(BUYER, directory, events, 0x5000);
    const first = await sellCar(a.ctx, car, await acceptTransfer(x.ctx, await startTransfer(a.ctx, car)), {
      erasable: false,
    });
    const later = new Date(NOW.getTime() + 3_600_000);
    for (const p of [a, x, b]) p.ctx.now = () => later;
    directory.state.now = () => later;
    await sellCar(x.ctx, car, await acceptTransfer(a.ctx, await startTransfer(x.ctx, car)), { erasable: false });
    expect(await claimCar(a.ctx, car)).toMatchObject({ state: "active" });
    await shareCar(a.ctx, { vehicle: car, to: GRANTEE, abilities: ["telemetry:read"] });

    // Only the app's grant is carried; the sale's grant is neither re-issued nor revoked.
    expect(await moveCar(a.ctx, b.ctx, car)).toEqual({ car, era: 2, reissued: 1, revoked: 1, dropped: [] });
    const summary = (g: { purpose?: string }) => g.purpose === SALE_SUMMARY_PURPOSE;
    expect((await listShares(a.ctx)).map((g) => [g.uri, g.to, g.purpose])).toEqual([
      [first.summaryGrant, BUYER, SALE_SUMMARY_PURPOSE],
    ]);
    expect((await listShares(b.ctx)).filter(summary)).toEqual([]);

    // B's next sale sweeps nothing of X's: X still holds its grant from A.
    await startTransfer(b.ctx, car);
    expect((await listShares(a.ctx)).map((g) => g.uri)).toEqual([first.summaryGrant]);
    expect((await listShares(b.ctx)).map((g) => g.to)).toEqual([GRANTEE]);
  });

  it("a retry after a submit that never landed keeps B's opening (a late landing of the first still opens with it)", async () => {
    const { a, b, car, directory } = await twoAccounts();
    directory.state.failSubmit = 1;
    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toThrow("directory down");
    const first = b.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;
    expect(directory.logs.get(car)).toHaveLength(1);

    await moveCar(a.ctx, b.ctx, car);
    expect(b.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record).toEqual(first);
    expect(directory.logs.get(car)!.at(-1)!.controlCommitment).toBe(controlCommitment(first));
  });

  it("listCars shows moved for the old account", async () => {
    const { a, b, car } = await twoAccounts();
    await moveCar(a.ctx, b.ctx, car);
    expect(await listCars(a.ctx)).toEqual([{ did: car, finished: true, state: "moved" }]);
    expect(await listCars(b.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
  });

  it("after a failed submit, the car shows incoming on to and active on from (never moved on an account that never had it)", async () => {
    const { a, b, car, directory } = await twoAccounts();
    directory.state.failSubmit = 1;
    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toThrow("directory down");
    expect(b.orgHost.store.get(VEHICLE_CONTROL)!.has(car)).toBe(true);
    expect(await listCars(b.ctx)).toEqual([{ did: car, finished: true, state: "incoming" }]);
    expect(await listCars(a.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
  });

  it("moves a car back: a fresh opening, never a commitment the log already used", async () => {
    const { a, b, car, directory } = await twoAccounts();
    await moveCar(a.ctx, b.ctx, car);
    expect(await moveCar(b.ctx, a.ctx, car)).toEqual({ car, era: 0, reissued: 0, revoked: 0, dropped: [] });
    const log = directory.logs.get(car)!;
    expect(log.map((op) => op.type)).toEqual(["plc_operation", "dimo_move", "dimo_move"]);
    expect(new Set(log.map((op) => op.controlCommitment)).size).toBe(3);
    expect(await listCars(a.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
    expect(await listCars(b.ctx)).toEqual([{ did: car, finished: true, state: "moved" }]);
  });
});

describe("moveCar never commits a commitment the car's log has held (did-directory ValidateMoveCommitment)", () => {
  it("a move back draws a fresh salt: the old account's genesis opening is never committed to again", async () => {
    const { a, b, car, directory } = await twoAccounts();
    const genesisOpening = a.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;
    await moveCar(a.ctx, b.ctx, car);
    const bOpening = b.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;

    // A still holds its era-0 opening, and the era is still 0: only a fresh salt keeps the move back
    // off the genesis commitment the log already carries.
    expect(await moveCar(b.ctx, a.ctx, car)).toMatchObject({ era: 0 });
    const back = a.orgHost.store.get(VEHICLE_CONTROL)!.get(car)!.record as ControlOpening;
    expect(back).toMatchObject({ controller: PERSON, era: 0 });
    expect(back.salt).not.toBe(genesisOpening.salt);

    // And A moves it on again, then B takes it back: every commitment the log carries is new.
    await moveCar(a.ctx, b.ctx, car);
    await moveCar(b.ctx, a.ctx, car);
    const log = directory.logs.get(car)!;
    expect(log.map((op) => op.type)).toEqual(["plc_operation", "dimo_move", "dimo_move", "dimo_move", "dimo_move"]);
    const commitments = log.map((op) => op.controlCommitment);
    expect(new Set(commitments).size).toBe(commitments.length);
    expect(commitments[1]).toBe(controlCommitment(bOpening));
    expect(await listCars(a.ctx)).toEqual([{ did: car, finished: true, state: "active" }]);
  });
});

describe("moveCar refuses", () => {
  it("refuses when from is not the controller", async () => {
    // A moved the car to B, then tries to move it again, to a third account.
    const { a, b, car, directory, events } = await twoAccounts();
    await moveCar(a.ctx, b.ctx, car);
    const c = account(THIRD, directory, events, 0x4000);
    directory.submit.mockClear();
    const err = await moveCar(a.ctx, c.ctx, car).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).code).toBe("car_not_controlled");
    expect(c.keys.made).toEqual([]);
    expect(c.orgHost.putRecord).not.toHaveBeenCalled();
    expect(directory.submit).not.toHaveBeenCalled();

    // A car A sold (car-transfer): its opening opens an earlier era.
    const sold = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      openings: [{ controller: PERSON, era: 0, salt: VECTOR_CAR_SALT }],
    });
    const d = account(OTHER, sold.directory, sold.events, 0x3000);
    await expect(moveCar(sold.ctx, d.ctx, VECTOR_CAR)).rejects.toMatchObject({ code: "car_not_controlled" });
    expect(d.keys.made).toEqual([]);
    expect(sold.directory.submit).not.toHaveBeenCalled();
  });

  it("an account with no opening for the car: car_unknown", async () => {
    const { a, b, car } = await twoAccounts();
    await expect(moveCar(b.ctx, a.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "car_unknown" });
    expect(a.keys.made).toHaveLength(1); // only the car's own genesis key
  });

  it("the same account on both sides: self_move, before any request", async () => {
    const { a, car, directory } = await twoAccounts();
    directory.auditLog.mockClear();
    await expect(moveCar(a.ctx, a.ctx, car)).rejects.toMatchObject({ name: "UsageError", code: "self_move" });
    expect(directory.auditLog).not.toHaveBeenCalled();
  });

  it("a car that is not a did:dimo DID: InvalidDidError, before any request", async () => {
    const { a, b, directory } = await twoAccounts();
    await expect(moveCar(a.ctx, b.ctx, "did:web:car")).rejects.toBeInstanceOf(InvalidDidError);
    expect(directory.auditLog).not.toHaveBeenCalled();
  });

  it("a deleted car: DeactivatedError, nothing written", async () => {
    const gone = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-tombstone-soft"],
      openings: [{ controller: PERSON, era: 0, salt: VECTOR_CAR_SALT }],
    });
    const d = account(OTHER, gone.directory, gone.events, 0x3000);
    await expect(moveCar(gone.ctx, d.ctx, VECTOR_CAR)).rejects.toBeInstanceOf(DeactivatedError);
    expect(d.orgHost.putRecord).not.toHaveBeenCalled();
  });

  it("no custody key of from is the head's rotation key: custody_key_missing, nothing written", async () => {
    const { a, b, car, directory } = await twoAccounts();
    a.ctx.custody = fakeCustody(0x5000);
    directory.submit.mockClear();
    await expect(moveCar(a.ctx, b.ctx, car)).rejects.toMatchObject({
      name: "PolicyError",
      code: "custody_key_missing",
    });
    expect(b.keys.made).toEqual([]);
    expect(b.orgHost.putRecord).not.toHaveBeenCalled();
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("an acceptance the new key did not sign: custody_acceptance_invalid, nothing submitted", async () => {
    const events: Events = [];
    const directory = fakeDirectory(events, freshPersonLog());
    const a = account(PERSON, directory, events, 0x2000);
    const { did: car } = await addCar(a.ctx);
    // B's custody names one key but signs with another.
    const real = fakeCustody(0x3000);
    const impostor = k1Signer("99".repeat(32));
    const custody: CarCustody = {
      createKey: async () => ({ didKey: (await real.createKey()).didKey, sign: impostor.sign }),
      keys: real.keys,
    };
    const b = account(OTHER, directory, events, 0x3000, custody);
    directory.submit.mockClear();
    const err = await moveCar(a.ctx, b.ctx, car).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyError);
    expect((err as PolicyError).code).toBe("custody_acceptance_invalid");
    expect(directory.submit).not.toHaveBeenCalled();
    expect(directory.logs.get(car)).toHaveLength(1);
  });
});
