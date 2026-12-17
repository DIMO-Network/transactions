import { describe, expect, it } from "vitest";

import { addCar } from "../../../src/accounts/cars/index.js";
import {
  buildCarMove,
  buildCarTombstone,
  computeCid,
  controlCommitment,
  encodeSigningPayload,
  type Operation,
  type UnsignedOperation,
} from "../../../src/accounts/core/index.js";
import { DirectoryRejectedError, HeadMovedError } from "../../../src/accounts/errors.js";
import { k1Signer, signedVector, vector } from "../helpers.js";

/** The account the vector moves hand the car to. */
const OTHER_ACCOUNT = vector("genesis-wallet-k1-signing-alias").did;
import {
  account,
  BUYER,
  type Events,
  fakeDirectory,
  freshPersonLog,
  NOW,
  PERSON,
  VECTOR_CAR,
  vectorCarCtx,
} from "./fakes.js";

/** The fake directory is what the refusal classifications are tested against: it must refuse in did-directory's order. */
describe("the fake directory refuses as did-directory does (internal/handlers/validate.go)", () => {
  async function car() {
    const events: Events = [];
    const directory = fakeDirectory(events, freshPersonLog());
    const a = account(PERSON, directory, events, 0x2000);
    const { did } = await addCar(a.ctx);
    const key = a.keys.made[0]!;
    const sign = async (u: UnsignedOperation): Promise<Operation> => ({
      ...u,
      sig: await key.sign(encodeSigningPayload(u)),
    });
    const genesis = directory.logs.get(did)![0]!;
    const move = (effectiveAt: string, prev = computeCid(genesis)) =>
      buildCarMove({
        did,
        head: genesis,
        prev,
        rotationKeys: [k1Signer("ab".repeat(32)).didKey],
        controlCommitment: controlCommitment({ controller: PERSON, era: 0, salt: "B".repeat(42) + "A" }),
        effectiveAt,
        log: [genesis],
      });
    return { directory, did, key, sign, genesis, move };
  }

  it("a deactivated head is refused (400) before prev is checked", async () => {
    const { directory, did, sign, genesis, move } = await car();
    await directory.submit(did, await sign(buildCarTombstone(computeCid(genesis), NOW, "soft")));
    // Signed against the genesis, which is no longer the head: still the deactivated 400, not a 409.
    const err = await directory.submit(did, await sign(move("2026-11-30T12:00:00Z"))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DirectoryRejectedError);
    expect((err as DirectoryRejectedError).message).toBe("invalid transition: DID has been deactivated");
  });

  it("prev is checked (409) before the signature (400)", async () => {
    const { directory, did, move } = await car();
    const unsigned = move("2026-11-30T12:00:00Z", "bafyreinotthehead");
    const forged = { ...unsigned, sig: await k1Signer("99".repeat(32)).sign(encodeSigningPayload(unsigned)) };
    await expect(directory.submit(did, forged)).rejects.toBeInstanceOf(HeadMovedError);
    const signedElsewhere = { ...move("2026-11-30T12:00:00Z"), sig: forged.sig };
    await expect(directory.submit(did, signedElsewhere)).rejects.toThrow(/^invalid signature: /);
  });

  it("the time rules come last: effectiveAt within 5 minutes of the directory clock, strictly after the era start", async () => {
    const { directory, did, sign, move } = await car();
    await expect(directory.submit(did, await sign(move("2026-11-30T12:05:01Z")))).rejects.toThrow(
      "invalid transition: effectiveAt must be within 5m0s of the directory clock"
    );
    await expect(directory.submit(did, await sign(move("2026-11-30T11:54:59Z")))).rejects.toThrow(/within 5m0s/);
    await expect(directory.submit(did, await sign(move("2026-11-30T12:05:00Z")))).resolves.toMatchObject({ did });
  });

  it("a transfer or move at the era start is refused: strictly after it", async () => {
    // car-transfer opened era 1 at 2026-06-01T00:00:00Z; the buyer's key 77 controls it.
    const { directory, signers } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-transfer"],
      person: BUYER,
      custody: ["77"],
      now: new Date("2026-06-01T00:00:00Z"),
    });
    const head = directory.logs.get(VECTOR_CAR)!.at(-1)!;
    const move = async (effectiveAt: string) => {
      const u = buildCarMove({
        did: VECTOR_CAR,
        head,
        prev: computeCid(head),
        rotationKeys: [k1Signer("ab".repeat(32)).didKey],
        controlCommitment: controlCommitment({ controller: BUYER, era: 1, salt: "C".repeat(42) + "A" }),
        effectiveAt,
        log: directory.logs.get(VECTOR_CAR)!,
      });
      return { ...u, sig: await signers[0]!.sign(encodeSigningPayload(u)) };
    };
    await expect(directory.submit(VECTOR_CAR, await move("2026-06-01T00:00:00Z"))).rejects.toThrow(
      "invalid transition: effectiveAt must be after the current era start 2026-06-01T00:00:00Z"
    );
    await expect(directory.submit(VECTOR_CAR, await move("2026-06-01T00:00:01Z"))).resolves.toMatchObject({
      did: VECTOR_CAR,
    });
  });

  it("a move to a commitment the log has held is refused, after the time rules (ValidateMoveCommitment)", async () => {
    const { directory } = await vectorCarCtx({
      ops: ["car-genesis-k1-custody", "car-move"],
      person: OTHER_ACCOUNT,
      custody: ["aa"],
      now: new Date("2026-08-01T00:00:00Z"),
    });
    await expect(directory.submit(VECTOR_CAR, signedVector("car-move-back-to-genesis-commitment"))).rejects.toThrow(
      "invalid transition: dimo_move must set a controlCommitment the DID has never held: this one was already held, and an opening of it would verify again"
    );
    expect(directory.logs.get(VECTOR_CAR)).toHaveLength(2);
  });
});
