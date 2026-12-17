import { describe, expect, it } from "vitest";

import {
  custodyChangeAt,
  erasOf,
  hardDeleteCovers,
  hardDeleteReach,
  logState,
  priorEraMode,
} from "../../../src/accounts/cars/car-log.js";
import { type Operation, PRIOR_ERA_SERVICE_ID, PRIOR_ERA_SERVICE_TYPE } from "../../../src/accounts/core/index.js";
import type { AuditEntry } from "../../../src/accounts/directory/client.js";
import {
  controlCases,
  signedVector,
  vector,
  VECTOR_CAR_MOVE_SALT,
  VECTOR_CAR_REVOKE_SINCE_SALT,
  VECTOR_CAR_SALT,
  VECTOR_CAR_TRANSFER_SALT,
} from "../helpers.js";

const CAR = vector("car-genesis-k1-custody").did;
const OWNER = vector("genesis-wallet-only").did;
const BUYER = vector("genesis-wallet-r1-signing").did;
/** The controller's other account, the one every vector move commits to. */
const OTHER_ACCOUNT = vector("genesis-wallet-k1-signing-alias").did;

/** An audit log as verifyAuditLog returns it; erasOf and logState read only the operations. */
const entries = (ops: Operation[]): AuditEntry[] =>
  ops.map((operation, i) => ({ did: CAR, cid: `cid${i}`, operation, createdAt: "2026-12-01T00:00:00Z" }));
const logOf = (...names: string[]): AuditEntry[] => entries(names.map(signedVector));

type WireEra = { number: number; start: string | null; controlCommitment: string };

describe("erasOf and the hard-delete walk follow the shared control-state vectors (did-directory ResolveControlState)", () => {
  it("has the move and prior-era cases", () => {
    const names = controlCases.map((c) => c.name);
    for (const n of [
      "genesis-revokesince-hard",
      "genesis-transfer-erasable-hard",
      "genesis-transfer-erasable-resale-protected-hard",
      "genesis-transfer-erasable-revokesince-resale-erasable-hard",
      "genesis-transfer-marker-not-alone-hard",
      "genesis-move-hard",
      "genesis-transfer-erasable-move-hard",
    ]) {
      expect(names).toContain(n);
    }
  });

  it.each(controlCases)(
    "$name: erasOf makes the vector's eras (number, start, latest commitment)",
    ({ ops, state }) => {
      const want = (state.eras as WireEra[]).map((e) => ({
        number: e.number,
        start: e.start,
        commitment: e.controlCommitment,
      }));
      expect(erasOf(logOf(...ops)).map(({ number, start, commitment }) => ({ number, start, commitment }))).toEqual(
        want
      );
    }
  );

  it.each(controlCases.filter((c) => c.state.hardDeleted === true))(
    "$name: the walk starts the deleted history where the directory does (hardDeletedFrom; absent: the whole history)",
    ({ ops, state }) => {
      const eras = erasOf(logOf(...ops));
      const reach = hardDeleteReach(eras);
      expect(eras[reach]!.start ?? undefined).toBe(state.hardDeletedFrom);
    }
  );

  it("records what opened each era: the genesis, a revoke_since, or a transfer with its marker read strictly", () => {
    const openers = (...names: string[]) => erasOf(logOf(...names)).map((e) => e.openedBy);
    expect(openers("car-genesis-k1-custody")).toEqual(["genesis"]);
    expect(openers("car-genesis-k1-custody", "car-revoke-since")).toEqual(["genesis", "revoke_since"]);
    expect(openers("car-genesis-k1-custody", "car-transfer")).toEqual(["genesis", "protected_transfer"]);
    expect(openers("car-genesis-k1-custody", "car-transfer-protected")).toEqual(["genesis", "protected_transfer"]);
    expect(openers("car-genesis-k1-custody", "car-transfer-erasable")).toEqual(["genesis", "erasable_transfer"]);
    for (const malformed of [
      "car-transfer-marker-wrong-type",
      "car-transfer-marker-not-alone",
      "car-transfer-marker-capitalized",
    ]) {
      expect(openers("car-genesis-k1-custody", malformed), malformed).toEqual(["genesis", "protected_transfer"]);
    }
  });

  it("the walk stops at the latest era a protected transfer opened, and runs to the genesis through revoke_since and erasable sales", () => {
    const reach = (...names: string[]) => hardDeleteReach(erasOf(logOf(...names)));
    expect(reach("car-genesis-k1-custody")).toBe(0);
    expect(reach("car-genesis-k1-custody", "car-revoke-since")).toBe(0);
    expect(reach("car-genesis-k1-custody", "car-transfer")).toBe(1);
    expect(reach("car-genesis-k1-custody", "car-transfer-erasable")).toBe(0);
    expect(reach("car-genesis-k1-custody", "car-transfer", "car-transfer-resale-erasable")).toBe(1);
    expect(reach("car-genesis-k1-custody", "car-transfer-erasable", "car-transfer-erasable-resale-protected")).toBe(2);
    expect(reach("car-genesis-k1-custody", "car-transfer-erasable", "car-transfer-erasable-move")).toBe(0);
    expect(hardDeleteReach([])).toBe(0);
  });

  it("hardDeleteCovers: an era at or after the walk's reach is covered, and an era number the log does not hold too, failing safe (State.EraHardDeleted)", () => {
    const covers = (names: string[], n: number) => hardDeleteCovers(erasOf(logOf(...names)), n);
    // A protected sale: the walk stops at era 1, so the seller's era 0 survives.
    const protectedSale = ["car-genesis-k1-custody", "car-transfer"];
    expect(covers(protectedSale, 0)).toBe(false);
    expect(covers(protectedSale, 1)).toBe(true);
    expect(covers(protectedSale, 2)).toBe(true); // no such era
    expect(covers(protectedSale, 9)).toBe(true); // no such era
    // An erasable sale: the walk reaches the genesis, so every era is covered, known or not.
    const erasableSale = ["car-genesis-k1-custody", "car-transfer-erasable"];
    for (const n of [0, 1, 2]) expect(covers(erasableSale, n), `era ${n}`).toBe(true);
    // A protected resale after an erasable sale: eras 0 and 1 survive, era 2 and beyond do not.
    const resale = ["car-genesis-k1-custody", "car-transfer-erasable", "car-transfer-erasable-resale-protected"];
    expect([0, 1, 2, 3].map((n) => covers(resale, n))).toEqual([false, false, true, true]);
    // No eras at all (not a car): nothing can show an era survives.
    expect(hardDeleteCovers([], 0)).toBe(true);
    // A number that is not an era number is never one the log holds.
    expect(covers(protectedSale, -1)).toBe(true);
    expect(covers(protectedSale, 0.5)).toBe(true);
  });
});

describe("priorEraMode: the seller's choice, read from the transfer exactly as the directory resolves it", () => {
  it("erasable only for the marker alone, id, type and endpoint byte for byte, on a dimo_transfer", () => {
    expect(priorEraMode(vector("car-transfer-erasable").unsigned)).toBe("erasable");
    expect(priorEraMode(vector("car-transfer-protected").unsigned)).toBe("protected");
    expect(priorEraMode(vector("car-transfer").unsigned)).toBe("protected");
    expect(priorEraMode(vector("car-transfer-marker-wrong-type").unsigned)).toBe("protected");
    expect(priorEraMode(vector("car-transfer-marker-not-alone").unsigned)).toBe("protected");
    expect(priorEraMode(vector("car-transfer-marker-capitalized").unsigned)).toBe("protected");
  });

  it("is protected on every other operation type, whatever it carries", () => {
    const marker = { [PRIOR_ERA_SERVICE_ID]: { type: PRIOR_ERA_SERVICE_TYPE, endpoint: "erasable" } };
    for (const name of ["car-move", "car-revoke-since", "car-tombstone-plain", "car-genesis-k1-custody"]) {
      expect(priorEraMode({ ...vector(name).unsigned, services: marker }), name).toBe("protected");
    }
  });
});

describe("erasOf: dimo_move re-commits the current era", () => {
  const moved = vector("car-move").unsigned.controlCommitment!;

  it("keeps the era's number, start and opener, and takes the move's commitment", () => {
    expect(erasOf(logOf("car-genesis-k1-custody", "car-move"))).toEqual([
      { number: 0, commitment: moved, start: null, openedBy: "genesis" },
    ]);
    const after = erasOf(logOf("car-genesis-k1-custody", "car-transfer-erasable", "car-transfer-erasable-move"));
    expect(after).toHaveLength(2);
    expect(after[1]).toEqual({
      number: 1,
      commitment: vector("car-transfer-erasable-move").unsigned.controlCommitment,
      start: "2026-06-01T00:00:00Z",
      openedBy: "erasable_transfer",
    });
  });

  it("skips a move whose effectiveAt does not parse as Go's RFC 3339, as resolution does (did-directory 3573583)", () => {
    const genesis = vector("car-genesis-k1-custody").unsigned.controlCommitment;
    const { effectiveAt: _at, ...absent } = signedVector("car-move");
    const cases: [string, Operation][] = [
      ["absent", absent as Operation],
      ...(["", "2026-07-01 00:00:00", "2026-07-01", "not a time"] as const).map((at): [string, Operation] => [
        JSON.stringify(at),
        { ...signedVector("car-move"), effectiveAt: at },
      ]),
    ];
    for (const [label, move] of cases) {
      expect(erasOf(entries([signedVector("car-genesis-k1-custody"), move])), label).toEqual([
        { number: 0, commitment: genesis, start: null, openedBy: "genesis" },
      ]);
    }
    // A fraction or an offset parses, as Go's time.Parse(time.RFC3339) reads them; the time itself is not used.
    for (const at of ["2026-07-01T00:00:00.5Z", "2026-07-01T02:00:00+02:00"]) {
      expect(
        erasOf(entries([signedVector("car-genesis-k1-custody"), { ...signedVector("car-move"), effectiveAt: at }]))[0]!
          .commitment,
        at
      ).toBe(moved);
    }
  });

  it("reads a transfer's or a revoke_since's times the same way: one Go's RFC 3339 refuses opens no era", () => {
    for (const at of ["2026-06-01 00:00:00", "2026-06-01"]) {
      const transfer = { ...signedVector("car-transfer"), effectiveAt: at };
      expect(erasOf(entries([signedVector("car-genesis-k1-custody"), transfer])), at).toHaveLength(1);
      const revoke = { ...signedVector("car-revoke-since"), revokeSince: at };
      expect(erasOf(entries([signedVector("car-genesis-k1-custody"), revoke])), at).toHaveLength(1);
    }
  });

  it("ignores a move with no commitment, and a move before any era", () => {
    const { controlCommitment: _c, ...bare } = signedVector("car-move");
    expect(erasOf(entries([signedVector("car-genesis-k1-custody"), bare]))[0]!.commitment).toBe(
      vector("car-genesis-k1-custody").unsigned.controlCommitment
    );
    expect(erasOf(entries([signedVector("genesis-wallet-only"), signedVector("car-move")]))).toEqual([]);
  });

  it("nothing after a tombstone changes the eras (the directory never resolves past one)", () => {
    const ops = [
      signedVector("car-genesis-k1-custody"),
      signedVector("car-tombstone-soft"),
      signedVector("car-move"),
      signedVector("car-transfer"),
    ];
    expect(erasOf(entries(ops))).toEqual([
      {
        number: 0,
        commitment: vector("car-genesis-k1-custody").unsigned.controlCommitment,
        start: null,
        openedBy: "genesis",
      },
    ]);
  });
});

describe("logState after a move", () => {
  const before = { controller: OWNER, era: 0, salt: VECTOR_CAR_SALT };
  const after = { controller: OTHER_ACCOUNT, era: 0, salt: VECTOR_CAR_MOVE_SALT };

  it("the new account's opening opens the era; the old account's no longer does", () => {
    const log = logOf("car-genesis-k1-custody", "car-move");
    expect(logState(log, after)).toBe("active");
    expect(logState(log, before)).toBe("sold");
    expect(logState(logOf("car-genesis-k1-custody", "car-move", "car-move-tombstone-hard"), after)).toBe(
      "deleted-hard"
    );
  });

  it("a buyer who moves keeps era 1; the seller and the buyer's old opening are out", () => {
    const log = logOf("car-genesis-k1-custody", "car-transfer", "car-transfer-move");
    expect(logState(log, { controller: OTHER_ACCOUNT, era: 1, salt: VECTOR_CAR_MOVE_SALT })).toBe("active");
    expect(logState(log, { controller: BUYER, era: 1, salt: VECTOR_CAR_TRANSFER_SALT })).toBe("sold");
    expect(logState(log, before)).toBe("sold");
    expect(
      logState(logOf("car-genesis-k1-custody", "car-revoke-since"), {
        controller: OWNER,
        era: 1,
        salt: VECTOR_CAR_REVOKE_SINCE_SALT,
      })
    ).toBe("active");
  });
});

describe("custodyChangeAt: a move's or transfer's effectiveAt", () => {
  it("is now to the second, the fraction dropped, in the genesis era", () => {
    expect(custodyChangeAt(new Date("2026-12-13T10:00:00.900Z"), null)).toBe("2026-12-13T10:00:00Z");
  });

  it("is now when the era started well before", () => {
    expect(custodyChangeAt(new Date("2026-12-13T10:00:00.900Z"), "2026-06-01T00:00:00Z")).toBe("2026-12-13T10:00:00Z");
  });

  it("is strictly after the era start: one second past its ceiling when now is not later", () => {
    expect(custodyChangeAt(new Date("2026-12-13T10:00:00.900Z"), "2026-12-13T10:00:00Z")).toBe("2026-12-13T10:00:01Z");
    expect(custodyChangeAt(new Date("2026-12-13T09:59:59Z"), "2026-12-13T10:00:00.0000001Z")).toBe(
      "2026-12-13T10:00:02Z"
    );
    expect(custodyChangeAt(new Date("2026-12-13T10:00:01Z"), "2026-12-13T10:00:00Z")).toBe("2026-12-13T10:00:01Z");
  });
});
