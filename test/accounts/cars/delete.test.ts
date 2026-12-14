import { describe, expect, expectTypeOf, it } from "vitest";

import {
  CarDeleteIncompleteError,
  type CarDeletion,
  deleteCar,
  type PendingCarDeletion,
  previewCarDelete,
  resumeCarDelete,
} from "../../../src/accounts/cars/index.js";
import {
  buildCarTombstone,
  buildCarTransfer,
  computeCid,
  controlCommitment,
  encodeSigningPayload,
  type Operation,
  type PriorEraMode,
} from "../../../src/accounts/core/index.js";
import {
  AccountSdkError,
  DeactivatedError,
  DirectoryRejectedError,
  InvalidDidError,
  NetworkError,
  PolicyError,
  UsageError,
} from "../../../src/accounts/errors.js";
import {
  k1Signer,
  signedVector,
  vector,
  VECTOR_CAR_MOVE_SALT,
  VECTOR_CAR_REVOKE_SINCE_SALT,
  VECTOR_CAR_SALT,
  VECTOR_CAR_TRANSFER_SALT,
} from "../helpers.js";
import { BUYER, PERSON, VECTOR_CAR, vectorCarCtx } from "./fakes.js";

const ERA0 = { controller: PERSON, era: 0, salt: VECTOR_CAR_SALT };
const BUYER_ERA1 = { controller: BUYER, era: 1, salt: VECTOR_CAR_TRANSFER_SALT };
const ERA1_AFTER_REVOKE = { controller: PERSON, era: 1, salt: VECTOR_CAR_REVOKE_SINCE_SALT };
/** The account car-move moved the car to (genesis-wallet-k1-signing-alias), and its opening of era 0. */
const MOVED_TO = vector("genesis-wallet-k1-signing-alias").did;
const MOVED_ERA0 = { controller: MOVED_TO, era: 0, salt: VECTOR_CAR_MOVE_SALT };
/** The person buys the car back from BUYER at era 2. */
const BACK_ERA2 = { controller: PERSON, era: 2, salt: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE" };

/**
 * BUYER (custody 0x77..77) sells the car back to PERSON after car-transfer (an unmarked, protected
 * sale), handing custody to 0xab..ab, with the given choice about the eras before.
 */
async function buyBack(priorEra: PriorEraMode): Promise<Operation> {
  const unsigned = buildCarTransfer({
    did: VECTOR_CAR,
    head: signedVector("car-transfer"),
    prev: vector("car-transfer").cid,
    rotationKeys: [k1Signer("ab".repeat(32)).didKey],
    controlCommitment: controlCommitment(BACK_ERA2),
    effectiveAt: "2026-10-01T00:00:00Z",
    priorEra,
  });
  return { ...unsigned, sig: await k1Signer("77".repeat(32)).sign(encodeSigningPayload(unsigned)) };
}

const submitted = (d: { submit: { mock: { calls: unknown[][] } } }): Operation[] =>
  d.submit.mock.calls.map((c) => c[1] as Operation);

describe("deleteCar: the vectors, byte for byte (payload, cid and Go's own signature)", () => {
  it("hard: exactly car-tombstone-hard (effectiveAt to the second, the fraction dropped)", async () => {
    const { ctx, directory, orgHost } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(submitted(directory)).toEqual([signedVector("car-tombstone-hard")]);
    expect(res).toEqual({
      car: VECTOR_CAR,
      mode: "hard",
      cid: vector("car-tombstone-hard").cid,
      deletedAt: new Date("2026-12-08T12:00:00Z"),
      priorErasRetained: [],
      priorErasErased: [],
    });
    // A car with no earlier era never reads the commit log.
    expect(orgHost.listCommits).not.toHaveBeenCalled();
    expect(directory.logs.get(VECTOR_CAR)!.at(-1)).toEqual(signedVector("car-tombstone-hard"));
  });

  it("soft: exactly car-tombstone-soft (the marker is written for soft too)", async () => {
    const { ctx, directory } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "soft" });
    expect(submitted(directory)).toEqual([signedVector("car-tombstone-soft")]);
    expect(res.cid).toBe(vector("car-tombstone-soft").cid);
    expect(res.priorErasRetained).toEqual([]);
    expect(res.priorErasErased).toEqual([]);
  });

  it("effectiveAt is the device clock corrected by clockOffsetMs (the servers' clock)", async () => {
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody"],
      openings: [ERA0],
      now: new Date("2026-12-08T11:57:00.200Z"),
    });
    await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard", clockOffsetMs: 180_000 });
    expect(submitted(directory)).toEqual([signedVector("car-tombstone-hard")]);
  });

  it("the buyer's hard delete after a sale: car-transfer-tombstone-hard, signed by the buyer's custody key; the seller's era is not theirs", async () => {
    const { ctx, directory, orgHost, signers } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      person: BUYER,
      openings: [BUYER_ERA1],
      custody: ["66", "77"],
    });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(submitted(directory)).toEqual([signedVector("car-transfer-tombstone-hard")]);
    expect(signers[0]!.sign).not.toHaveBeenCalled();
    expect(signers[1]!.sign).toHaveBeenCalledTimes(1);
    expect(orgHost.listCommits).toHaveBeenCalledTimes(1);
    expect(res.priorErasRetained).toEqual([]);
    // The seller did not consent (an unmarked sale is protected): era 0 stays out of the delete.
    expect(res.priorErasErased).toEqual([]);
  });

  it("the buyer's hard delete after an erasable sale: car-transfer-erasable-tombstone-hard also erases the seller's era 0", async () => {
    const { ctx, directory, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer-erasable"],
      person: BUYER,
      openings: [BUYER_ERA1],
      custody: ["77"],
    });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(submitted(directory)).toEqual([signedVector("car-transfer-erasable-tombstone-hard")]);
    expect(res.priorErasErased).toEqual([0]);
    expect(res.priorErasRetained).toEqual([]);
    // Every earlier era is erased: no era can be retained, so the commit log is never read.
    expect(orgHost.listCommits).not.toHaveBeenCalled();
  });

  it("hard after the owner's revoke_since: car-revoke-since-tombstone-hard erases era 0 too (the same controller held it)", async () => {
    const { ctx, directory, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-revoke-since"],
      openings: [ERA0, ERA1_AFTER_REVOKE],
      custody: ["66", "88"],
    });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(submitted(directory)).toEqual([signedVector("car-revoke-since-tombstone-hard")]);
    expect(res.priorErasErased).toEqual([0]);
    expect(res.priorErasRetained).toEqual([]);
    expect(orgHost.listCommits).not.toHaveBeenCalled();
  });

  it("hard after a move: car-move-tombstone-hard, signed by the custody key the move handed over; one era, nothing before it", async () => {
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-move"],
      person: MOVED_TO,
      openings: [MOVED_ERA0],
      custody: ["aa"],
    });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(submitted(directory)).toEqual([signedVector("car-move-tombstone-hard")]);
    expect(res).toMatchObject({ priorErasErased: [], priorErasRetained: [] });
  });

  it("priorErasRetained: the person's own eras the walk does not reach (sold, then bought back)", async () => {
    // A protected buy-back stops the walk at era 2: eras 0 (theirs) and 1 (BUYER's) keep their history.
    const kept = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      extra: [await buyBack("protected")],
      openings: [ERA0, BACK_ERA2],
      custody: ["ab"],
    });
    expect(await deleteCar(kept.ctx, { car: VECTOR_CAR, mode: "hard" })).toMatchObject({
      priorErasRetained: [0],
      priorErasErased: [],
    });
    // An erasable buy-back reaches BUYER's era 1 and stops at the protected sale that opened it.
    const erased = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      extra: [await buyBack("erasable")],
      openings: [ERA0, BACK_ERA2],
      custody: ["ab"],
    });
    expect(await deleteCar(erased.ctx, { car: VECTOR_CAR, mode: "hard" })).toMatchObject({
      priorErasRetained: [0],
      priorErasErased: [1],
    });
    // The record never held era 0's opening: nothing retained to report.
    const fresh = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      extra: [await buyBack("protected")],
      openings: [BACK_ERA2],
      custody: ["ab"],
    });
    expect((await deleteCar(fresh.ctx, { car: VECTOR_CAR, mode: "hard" })).priorErasRetained).toEqual([]);
    // Soft refuses no era: nothing is read, nothing reported.
    const soft = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      extra: [await buyBack("erasable")],
      openings: [ERA0, BACK_ERA2],
      custody: ["ab"],
    });
    expect(await deleteCar(soft.ctx, { car: VECTOR_CAR, mode: "soft" })).toMatchObject({
      priorErasRetained: [],
      priorErasErased: [],
    });
    expect(soft.orgHost.listCommits).not.toHaveBeenCalled();
  });

  it("effectiveAt is never before the current era's start (a sale a moment ahead of the clock)", async () => {
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      person: BUYER,
      openings: [BUYER_ERA1],
      custody: ["77"],
      now: new Date("2026-05-31T23:58:30Z"),
    });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "soft" });
    expect(submitted(directory)[0]!.effectiveAt).toBe("2026-06-01T00:00:00Z");
    expect(res.deletedAt).toEqual(new Date("2026-06-01T00:00:00Z"));
  });
});

describe("deleteCar refuses before signing", () => {
  it("a car the person sold (their opening opens an earlier era): car_not_controlled", async () => {
    const { ctx, directory, signers } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      openings: [ERA0],
      custody: ["66", "77"],
    });
    const err = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).code).toBe("car_not_controlled");
    expect(signers.every((s) => s.sign.mock.calls.length === 0)).toBe(true);
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("a car already deleted: DeactivatedError", async () => {
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-tombstone-soft"],
      openings: [ERA0],
    });
    await expect(deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" })).rejects.toBeInstanceOf(DeactivatedError);
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("no opening for the car: car_unknown", async () => {
    const { ctx } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"] });
    await expect(deleteCar(ctx, { car: VECTOR_CAR, mode: "soft" })).rejects.toMatchObject({ code: "car_unknown" });
  });

  it("no custody key is the head's rotation key: custody_key_missing", async () => {
    // Custody holds only another car's key.
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody"],
      openings: [ERA0],
      custody: ["77"],
    });
    await expect(deleteCar(ctx, { car: VECTOR_CAR, mode: "soft" })).rejects.toMatchObject({
      code: "custody_key_missing",
    });
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("a mode other than soft or hard, or a car that is not a did:dimo DID, before any request", async () => {
    const { ctx, directory, orgHost } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    const bad = await deleteCar(ctx, { car: VECTOR_CAR, mode: "erase" as "hard" }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(PolicyError);
    expect((bad as PolicyError).code).toBe("delete_mode_invalid");
    await expect(deleteCar(ctx, { car: "did:web:car", mode: "soft" })).rejects.toBeInstanceOf(InvalidDidError);
    expect(orgHost.getRecord).not.toHaveBeenCalled();
    expect(directory.auditLog).not.toHaveBeenCalled();
  });
});

describe("a deletion is resumable and never signs twice", () => {
  async function failedOnce() {
    const made = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    made.directory.state.failSubmit = 1;
    const err = await deleteCar(made.ctx, { car: VECTOR_CAR, mode: "hard" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarDeleteIncompleteError);
    expect(err).toBeInstanceOf(AccountSdkError);
    expect((err as CarDeleteIncompleteError).code).toBe("car_delete_incomplete");
    expect(made.signers[0]!.sign).toHaveBeenCalledTimes(1);
    return { ...made, pending: (err as CarDeleteIncompleteError).pending, err: err as CarDeleteIncompleteError };
  }

  it("resumeCarDelete submits the stored tombstone without signing again", async () => {
    const { ctx, directory, signers, pending } = await failedOnce();
    expect(pending).toMatchObject({ car: VECTOR_CAR, mode: "hard", prevCid: vector("car-genesis-k1-custody").cid });
    expect(pending.signedTombstone).toEqual(signedVector("car-tombstone-hard"));
    const res = await resumeCarDelete(ctx, pending);
    expect(res.cid).toBe(vector("car-tombstone-hard").cid);
    expect(signers[0]!.sign).toHaveBeenCalledTimes(1);
    expect(directory.logs.get(VECTOR_CAR)!.at(-1)).toEqual(signedVector("car-tombstone-hard"));
  });

  it("the pending deletion survives JSON (it is plain data) and is kept off the error's enumerable fields", async () => {
    const { ctx, err, pending, signers } = await failedOnce();
    expect(Object.keys(err)).not.toContain("pending");
    expect(JSON.stringify(err)).not.toContain(pending.signedTombstone.sig);
    const restored = JSON.parse(JSON.stringify(pending)) as PendingCarDeletion;
    await expect(resumeCarDelete(ctx, restored)).resolves.toMatchObject({ cid: vector("car-tombstone-hard").cid });
    expect(signers[0]!.sign).toHaveBeenCalledTimes(1);
  });

  it("a pending deletion saved before priorErasErased existed still resumes: the list reads as empty", async () => {
    const { ctx, directory, pending } = await failedOnce();
    const { priorErasErased: _gone, ...old } = pending;
    // The pending type says the field may be missing (one an older SDK saved); the result always has it.
    expectTypeOf<PendingCarDeletion["priorErasErased"]>().toEqualTypeOf<number[] | undefined>();
    expectTypeOf<CarDeletion["priorErasErased"]>().toEqualTypeOf<number[]>();
    const saved: PendingCarDeletion = old;
    const res = await resumeCarDelete(ctx, saved);
    expect(res).toMatchObject({ cid: vector("car-tombstone-hard").cid, priorErasErased: [] });
    expect(directory.logs.get(VECTOR_CAR)!.at(-1)).toEqual(signedVector("car-tombstone-hard"));
    // Already applied: the same answer, read from the head.
    await expect(resumeCarDelete(ctx, saved)).resolves.toMatchObject({ priorErasErased: [] });
  });

  it("resuming a deletion the directory already applied returns done, with no submit", async () => {
    const { ctx, directory, pending } = await failedOnce();
    await resumeCarDelete(ctx, pending);
    directory.submit.mockClear();
    await expect(resumeCarDelete(ctx, pending)).resolves.toMatchObject({ cid: vector("car-tombstone-hard").cid });
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("a lost answer: the submit applied, the response did not arrive; deleteCar sees its tombstone at the head and returns done", async () => {
    const { ctx, directory, signers } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    const real = directory.submit.getMockImplementation()!;
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      await real(did, op);
      throw new NetworkError("directory", new TypeError("connection reset"));
    });
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(res.cid).toBe(vector("car-tombstone-hard").cid);
    expect(signers[0]!.sign).toHaveBeenCalledTimes(1);
  });

  it("the head moved past the signed tombstone: car_delete_stale, nothing submitted (deleteCar signs a fresh one)", async () => {
    const { ctx, directory, pending } = await failedOnce();
    // Someone else deleted the car meanwhile, soft, with the same custody key.
    const other = buildCarTombstone(pending.prevCid, new Date("2026-12-08T12:00:05Z"), "soft");
    const key = (await ctx.custody.keys())[0]!;
    directory.logs.get(VECTOR_CAR)!.push({ ...other, sig: await key.sign(encodeSigningPayload(other)) });
    directory.submit.mockClear();
    const err = await resumeCarDelete(ctx, pending).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarDeleteIncompleteError);
    expect((err as CarDeleteIncompleteError).code).toBe("car_delete_stale");
    expect((err as CarDeleteIncompleteError).appliedMode).toBe("soft");
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("a late resume (effectiveAt now out of the directory's 5-minute window) is car_delete_clock_skew", async () => {
    const { ctx, directory, pending } = await failedOnce();
    directory.submit.mockRejectedValueOnce(
      new DirectoryRejectedError("invalid transition: effectiveAt must be within 5m0s of the directory clock")
    );
    const late = await resumeCarDelete(ctx, pending).catch((e: unknown) => e);
    expect((late as CarDeleteIncompleteError).code).toBe("car_delete_clock_skew");
    expect((late as CarDeleteIncompleteError).appliedMode).toBeUndefined();
  });

  it("any other directory refusal (400) is car_delete_stale", async () => {
    const { ctx, directory, pending } = await failedOnce();
    directory.submit.mockRejectedValueOnce(new DirectoryRejectedError("invalid update operation: something else"));
    const err = await resumeCarDelete(ctx, pending).catch((e: unknown) => e);
    expect((err as CarDeleteIncompleteError).code).toBe("car_delete_stale");
    expect((err as Error).cause).toBeInstanceOf(DirectoryRejectedError);
    expect(computeCid(pending.signedTombstone)).toBe(vector("car-tombstone-hard").cid);
  });
});

describe("previewCarDelete: what a delete would do, read-only", () => {
  it("hard after the owner's revoke_since: active, era 0 erased too; nothing signed or submitted", async () => {
    const { ctx, directory, signers } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-revoke-since"],
      openings: [ERA0, ERA1_AFTER_REVOKE],
      custody: ["88"],
    });
    expect(await previewCarDelete(ctx, { car: VECTOR_CAR, mode: "hard" })).toEqual({
      state: "active",
      priorErasRetained: [],
      priorErasErased: [0],
    });
    expect(signers[0]!.sign).not.toHaveBeenCalled();
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("hard after a buy-back: the eras the delete would erase and the person's own eras it would not", async () => {
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      extra: [await buyBack("erasable")],
      openings: [ERA0, BACK_ERA2],
      custody: ["ab"],
    });
    expect(await previewCarDelete(ctx, { car: VECTOR_CAR, mode: "hard" })).toEqual({
      state: "active",
      priorErasRetained: [0],
      priorErasErased: [1],
    });
    expect(directory.submit).not.toHaveBeenCalled();
  });

  it("soft retains nothing to report and reads no commit log", async () => {
    const { ctx, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-revoke-since"],
      openings: [ERA0, ERA1_AFTER_REVOKE],
      custody: ["88"],
    });
    expect(await previewCarDelete(ctx, { car: VECTOR_CAR, mode: "soft" })).toEqual({
      state: "active",
      priorErasRetained: [],
      priorErasErased: [],
    });
    expect(orgHost.listCommits).not.toHaveBeenCalled();
  });

  it("reports the state of a car that cannot be deleted: sold, deleted, unfinished", async () => {
    const sold = await vectorCarCtx({ ops: ["car-genesis-k1-custody", "car-transfer"], openings: [ERA0] });
    expect(await previewCarDelete(sold.ctx, { car: VECTOR_CAR, mode: "hard" })).toEqual({
      state: "sold",
      priorErasRetained: [],
      priorErasErased: [],
    });
    const gone = await vectorCarCtx({ ops: ["car-genesis-k1-custody", "car-tombstone-hard"], openings: [ERA0] });
    expect((await previewCarDelete(gone.ctx, { car: VECTOR_CAR, mode: "hard" })).state).toBe("deleted-hard");
    const plain = await vectorCarCtx({ ops: ["car-genesis-k1-custody", "car-tombstone-plain"], openings: [ERA0] });
    expect((await previewCarDelete(plain.ctx, { car: VECTOR_CAR, mode: "hard" })).state).toBe("deleted-soft");
    const unknown = await vectorCarCtx({ ops: [] });
    await unknown.ctx.orgHost.putRecord(
      PERSON,
      "network.dimo.org.vehicleControl",
      "did:dimo:dddddddddddddddddddddddd",
      ERA0
    );
    expect(await previewCarDelete(unknown.ctx, { car: "did:dimo:dddddddddddddddddddddddd", mode: "soft" })).toEqual({
      state: "unfinished",
      priorErasRetained: [],
      priorErasErased: [],
    });
  });

  it("a commit log the host will not serve makes priorErasRetained unknown (null), never an error", async () => {
    const { ctx, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      person: BUYER,
      openings: [BUYER_ERA1],
      custody: ["77"],
    });
    orgHost.listCommits.mockRejectedValueOnce(new Error("org host down"));
    expect(await previewCarDelete(ctx, { car: VECTOR_CAR, mode: "hard" })).toEqual({
      state: "active",
      priorErasRetained: null,
      priorErasErased: [],
    });
  });
});

describe("deleteCar: hardening", () => {
  it("a commit log the host will not serve does not block a hard delete: priorErasRetained is null", async () => {
    const { ctx, directory, orgHost } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      person: BUYER,
      openings: [BUYER_ERA1],
      custody: ["77"],
    });
    orgHost.listCommits.mockRejectedValueOnce(new Error("org host down"));
    const res = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" });
    expect(res.priorErasRetained).toBeNull();
    expect(submitted(directory)).toEqual([signedVector("car-transfer-tombstone-hard")]);
  });

  it("an era start with a sub-millisecond fraction rounds effectiveAt up to the next whole second", async () => {
    const seller = k1Signer("66".repeat(32));
    const t = { ...vector("car-transfer").unsigned, effectiveAt: "2026-06-01T00:00:00.0000001Z" };
    const transfer = { ...t, sig: await seller.sign(encodeSigningPayload(t)) };
    const { ctx, directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody"],
      extra: [transfer],
      person: BUYER,
      openings: [BUYER_ERA1],
      custody: ["77"],
      now: new Date("2026-05-31T23:59:00Z"),
    });
    await deleteCar(ctx, { car: VECTOR_CAR, mode: "soft" });
    expect(submitted(directory)[0]!.effectiveAt).toBe("2026-06-01T00:00:01Z");
  });

  it("the directory's out-of-window effectiveAt is car_delete_clock_skew, not stale, and says to pass clockOffsetMs", async () => {
    const { ctx, directory } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    directory.submit.mockRejectedValueOnce(
      new DirectoryRejectedError("invalid transition: effectiveAt must be within 5m0s of the directory clock")
    );
    const err = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarDeleteIncompleteError);
    expect((err as CarDeleteIncompleteError).code).toBe("car_delete_clock_skew");
    expect((err as Error).message).toMatch(/clockOffsetMs/);
  });

  it("another tombstone applied first: car_delete_stale names the mode it applied with (hard asked, soft applied)", async () => {
    const { ctx, directory } = await vectorCarCtx({ ops: ["car-genesis-k1-custody"], openings: [ERA0] });
    const key = (await ctx.custody.keys())[0]!;
    const real = directory.submit.getMockImplementation()!;
    // A concurrent soft delete lands between deleteCar's read and its submit.
    directory.submit.mockImplementationOnce(async (did: string, op: Operation) => {
      const other = buildCarTombstone(op.prev!, new Date("2026-12-08T11:59:58Z"), "soft");
      await real(did, { ...other, sig: await key.sign(encodeSigningPayload(other)) });
      return real(did, op);
    });
    const err = await deleteCar(ctx, { car: VECTOR_CAR, mode: "hard" }).catch((e: unknown) => e);
    expect((err as CarDeleteIncompleteError).code).toBe("car_delete_stale");
    expect((err as CarDeleteIncompleteError).appliedMode).toBe("soft");
    expect((err as Error).message).toMatch(/soft/);
  });
});
