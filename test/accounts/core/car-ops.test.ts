import { describe, expect, it } from "vitest";

import {
  assertCarDid,
  buildCarGenesis,
  buildCarMove,
  buildCarTombstone,
  buildCarTransfer,
  type CarCustodyChange,
  computeCid,
  controlCommitment,
  DELETE_SERVICE_ID,
  DELETE_SERVICE_TYPE,
  deriveDid,
  encodeOperationCbor,
  encodeSigningPayload,
  EncodingError,
  type Operation,
  PolicyError,
  type PolicyErrorCode,
  PRIOR_ERA_SERVICE_ID,
  PRIOR_ERA_SERVICE_TYPE,
  type PriorEraMode,
  rfc3339Seconds,
  type UnsignedOperation,
} from "../../../src/accounts/core/index.js";
import { DeactivatedError, InvalidDidError } from "../../../src/accounts/errors.js";
import vectors from "../fixtures/did-ops.json";
import {
  k1Signer,
  signedVector,
  VECTOR_CAR_MOVE_SALT,
  VECTOR_CAR_RESALE_SALT,
  VECTOR_CAR_SALT,
  VECTOR_CAR_TRANSFER_SALT,
} from "../helpers.js";

type Case = {
  name: string;
  unsigned: UnsignedOperation;
  payloadHex: string;
  cborHex: string;
  did: string;
  cid: string;
  sig: string;
  signerDidKey: string;
  signerPrivateKeyHex: string;
};
const c = (vectors.cases as unknown as Case[]).find((x) => x.name === "car-genesis-k1-custody")!;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("car genesis vector", () => {
  it("encodes like Go", () => {
    expect(hex(encodeSigningPayload(c.unsigned))).toBe(c.payloadHex);
    expect(hex(encodeOperationCbor(c.unsigned))).toBe(c.cborHex);
    expect(computeCid(c.unsigned)).toBe(c.cid);
    expect(deriveDid(c.unsigned)).toBe(c.did);
  });

  it("buildCarGenesis reproduces it", () => {
    const op = buildCarGenesis({ custodyKey: c.signerDidKey, commitment: c.unsigned.controlCommitment! });
    expect(op).toEqual(c.unsigned);
    expect(deriveDid(op)).toBe(c.did);
  });

  it("an operation without a commitment encodes as before", () => {
    const { controlCommitment: _drop, ...rest } = c.unsigned;
    expect(new TextDecoder().decode(encodeSigningPayload(rest))).not.toContain("controlCommitment");
  });
});

describe("assertCarDid", () => {
  const good = c.unsigned;
  const key = c.signerDidKey;
  const code = (op: UnsignedOperation): PolicyErrorCode | undefined => {
    try {
      assertCarDid(op, key);
    } catch (e) {
      expect(e).toBeInstanceOf(PolicyError);
      return (e as PolicyError).code;
    }
    return undefined;
  };

  it("accepts the vector", () => expect(code(good)).toBeUndefined());
  it("rotation_locked", () => {
    expect(code({ ...good, rotationKeys: [] })).toBe("rotation_locked");
    expect(code({ ...good, rotationKeys: [key, key] })).toBe("rotation_locked");
    expect(code({ ...good, rotationKeys: ["did:key:other"] })).toBe("rotation_locked");
  });
  it("controlled_has_methods", () => {
    expect(code({ ...good, verificationMethods: { signing: key } })).toBe("controlled_has_methods");
  });
  it("aliases_not_allowed", () => {
    expect(code({ ...good, alsoKnownAs: ["at://x"] })).toBe("aliases_not_allowed");
  });
  it("services_not_allowed", () => {
    expect(code({ ...good, services: { s: { type: "t", endpoint: "https://x" } } })).toBe("services_not_allowed");
  });
  it("commitment_invalid", () => {
    expect(code({ ...good, controlCommitment: undefined })).toBe("commitment_invalid");
    expect(code({ ...good, controlCommitment: "sha256:short" })).toBe("commitment_invalid");
    expect(code({ ...good, controlCommitment: "md5:" + good.controlCommitment!.slice(7) })).toBe("commitment_invalid");
  });
});

describe("buildCarTombstone", () => {
  const named = (n: string) => (vectors.cases as unknown as Case[]).find((x) => x.name === n)!;
  it.each([
    ["car-tombstone-soft", "car-genesis-k1-custody", "soft"],
    ["car-tombstone-hard", "car-genesis-k1-custody", "hard"],
    ["car-transfer-tombstone-hard", "car-transfer", "hard"],
    ["car-revoke-since-tombstone-hard", "car-revoke-since", "hard"],
  ] as const)("reproduces %s: payload, CBOR and cid", (name, prev, mode) => {
    const v = named(name);
    const op = buildCarTombstone(named(prev).cid, new Date("2026-12-08T12:00:00.999Z"), mode);
    expect(op).toEqual(v.unsigned);
    expect(hex(encodeSigningPayload(op))).toBe(v.payloadHex);
    expect(hex(encodeOperationCbor(op))).toBe(v.cborHex);
    expect(computeCid(op)).toBe(v.cid);
  });

  it("encodes Go's tombstone field order: empty lists and maps kept, no controlCommitment, the marker, effectiveAt, prev", () => {
    const op = buildCarTombstone("QmPrev", new Date("2026-12-08T12:00:00Z"), "hard");
    expect(new TextDecoder().decode(encodeSigningPayload(op))).toBe(
      '{"type":"plc_tombstone","rotationKeys":[],"verificationMethods":{},"alsoKnownAs":[],' +
        `"services":{"${DELETE_SERVICE_ID}":{"type":"${DELETE_SERVICE_TYPE}","endpoint":"hard"}},` +
        '"effectiveAt":"2026-12-08T12:00:00Z","prev":"QmPrev"}'
    );
  });

  it("refuses a mode other than soft or hard, and an invalid Date", () => {
    const at = new Date("2026-12-08T12:00:00Z");
    let err: unknown;
    try {
      buildCarTombstone("QmPrev", at, "plain" as "soft");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PolicyError);
    expect((err as PolicyError).code).toBe("delete_mode_invalid");
    expect(() => buildCarTombstone("QmPrev", new Date("nope"), "soft")).toThrow(EncodingError);
  });
});

describe("rfc3339Seconds", () => {
  it("drops the fraction (never rounds up) and writes Z", () => {
    expect(rfc3339Seconds(new Date("2026-12-08T11:59:59.999Z"))).toBe("2026-12-08T11:59:59Z");
    expect(rfc3339Seconds(new Date(Date.UTC(2026, 0, 2, 3, 4, 5)))).toBe("2026-01-02T03:04:05Z");
  });
  it("refuses a year outside RFC 3339's four digits", () => {
    expect(() => rfc3339Seconds(new Date(Date.UTC(10000, 0, 1)))).toThrow(EncodingError);
  });
});

describe("buildCarMove and buildCarTransfer: Go's vectors, byte for byte, and Go's own signature", () => {
  const named = (n: string) => (vectors.cases as unknown as Case[]).find((x) => x.name === n)!;
  const CAR = named("car-genesis-k1-custody").did;
  const did = (n: string) => named(n).did;

  /** The arguments that rebuild vector `name` on its head `prev`: the commitment from its opening. */
  const args = (name: string, prev: string, opening: { controller: string; era: number; salt: string }) => {
    const v = named(name);
    return {
      did: CAR,
      head: signedVector(prev) as Operation,
      prev: named(prev).cid,
      rotationKeys: [...v.unsigned.rotationKeys],
      controlCommitment: controlCommitment(opening),
      effectiveAt: v.unsigned.effectiveAt!,
    } satisfies CarCustodyChange;
  };

  /** The op is the vector's, encodes like Go, and the head's custody key signs it to Go's signature. */
  async function expectVector(op: UnsignedOperation, name: string) {
    const v = named(name);
    expect(op).toEqual(v.unsigned);
    expect(hex(encodeSigningPayload(op))).toBe(v.payloadHex);
    expect(hex(encodeOperationCbor(op))).toBe(v.cborHex);
    expect(computeCid(op)).toBe(v.cid);
    // did-directory's TestControlStateVectorsAreSignedChains runs ValidateUpdate, ValidateTransferMarker and
    // ValidateTransition on exactly this signed operation after its head.
    expect(await k1Signer(v.signerPrivateKeyHex).sign(encodeSigningPayload(op))).toBe(v.sig);
  }

  const other = { controller: did("genesis-wallet-k1-signing-alias"), salt: VECTOR_CAR_MOVE_SALT };
  /** The car's log up to `head`, as buildCarMove reads it (a move's commitment is held to the whole log). */
  const logTo = (...names: string[]) => names.map((n) => signedVector(n) as UnsignedOperation);
  it.each([
    ["car-move", ["car-genesis-k1-custody"], 0],
    ["car-transfer-move", ["car-genesis-k1-custody", "car-transfer"], 1],
    // The head carries the erasable marker; the move must not.
    ["car-transfer-erasable-move", ["car-genesis-k1-custody", "car-transfer-erasable"], 1],
  ] as const)("buildCarMove reproduces %s (after %j, era %d)", async (name, log, era) => {
    await expectVector(buildCarMove({ ...args(name, log.at(-1)!, { ...other, era }), log: logTo(...log) }), name);
  });

  describe("car-move-back-to-genesis-commitment: a move to a commitment the log has held", () => {
    const back = named("car-move-back-to-genesis-commitment");
    const moveBack = {
      did: CAR,
      head: signedVector("car-move") as Operation,
      prev: named("car-move").cid,
      rotationKeys: [...back.unsigned.rotationKeys],
      // The owner's genesis opening: the commitment car-genesis-k1-custody carried.
      controlCommitment: controlCommitment({ controller: did("genesis-wallet-only"), era: 0, salt: VECTOR_CAR_SALT }),
      effectiveAt: back.unsigned.effectiveAt!,
    } satisfies CarCustodyChange;

    it("is refused with the whole log (did-directory ValidateMoveCommitment): commitment_invalid, before anything is signed", () => {
      expect(moveBack.controlCommitment).toBe(named("car-genesis-k1-custody").unsigned.controlCommitment);
      let err: unknown;
      try {
        buildCarMove({ ...moveBack, log: logTo("car-genesis-k1-custody", "car-move") });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PolicyError);
      expect((err as PolicyError).code).toBe("commitment_invalid");
      expect((err as Error).message).toMatch(/already held/);
      // Any earlier operation's commitment is refused, not only the era's: here the sale's.
      const sold = { ...args("car-transfer-move", "car-transfer", { ...other, era: 1 }) };
      const genesisCommitment = named("car-genesis-k1-custody").unsigned.controlCommitment!;
      expect(() =>
        buildCarMove({
          ...sold,
          controlCommitment: genesisCommitment,
          log: logTo("car-genesis-k1-custody", "car-transfer"),
        })
      ).toThrow(/already held/);
    });

    it("passes every rule that sees only the head: with the head alone for its log it is Go's vector, byte for byte", async () => {
      await expectVector(buildCarMove({ ...moveBack, log: logTo("car-move") }), "car-move-back-to-genesis-commitment");
    });
  });

  const buyer = { controller: did("genesis-wallet-r1-signing"), era: 1, salt: VECTOR_CAR_TRANSFER_SALT };
  const resale = { controller: did("genesis-wallet-k1-signing-alias"), salt: VECTOR_CAR_RESALE_SALT };
  it.each([
    ["car-transfer-protected", "car-genesis-k1-custody", buyer, "protected"],
    ["car-transfer-erasable", "car-genesis-k1-custody", buyer, "erasable"],
    ["car-transfer-resale-erasable", "car-transfer", { ...resale, era: 2 }, "erasable"],
    // The head carries the erasable marker; the transfer writes its own, never the head's.
    ["car-transfer-erasable-resale-protected", "car-transfer-erasable", { ...resale, era: 2 }, "protected"],
    [
      "car-transfer-erasable-revoke-since-resale-erasable",
      "car-transfer-erasable-revoke-since",
      { ...resale, era: 3 },
      "erasable",
    ],
  ] as const)("buildCarTransfer reproduces %s (after %s)", async (name, prev, opening, priorEra) => {
    await expectVector(buildCarTransfer({ ...args(name, prev, opening), priorEra }), name);
  });

  it("writes the marker as the transfer's only service, protected included, and a move writes none", () => {
    const base = args("car-transfer-protected", "car-genesis-k1-custody", buyer);
    for (const mode of ["protected", "erasable"] as const) {
      expect(buildCarTransfer({ ...base, priorEra: mode }).services).toEqual({
        [PRIOR_ERA_SERVICE_ID]: { type: PRIOR_ERA_SERVICE_TYPE, endpoint: mode },
      });
    }
    expect(PRIOR_ERA_SERVICE_ID).toBe("dimo_prior_era");
    expect(PRIOR_ERA_SERVICE_TYPE).toBe("DimoPriorEraMode");
    expect(
      buildCarMove({
        ...args("car-transfer-erasable-move", "car-transfer-erasable", { ...other, era: 1 }),
        log: logTo("car-genesis-k1-custody", "car-transfer-erasable"),
      }).services
    ).toEqual({});
  });

  it("assertCarDid still refuses the marker: only the transfer builder writes it", () => {
    const t = buildCarTransfer({
      ...args("car-transfer-erasable", "car-genesis-k1-custody", buyer),
      priorEra: "erasable",
    });
    expect(() => assertCarDid(t, t.rotationKeys[0]!)).toThrow(PolicyError);
  });

  describe("refusals, before anything is signed", () => {
    const moveArgs = args("car-move", "car-genesis-k1-custody", { ...other, era: 0 });
    const both: [string, (a: CarCustodyChange) => UnsignedOperation][] = [
      ["buildCarMove", (a) => buildCarMove({ ...a, log: logTo("car-genesis-k1-custody") })],
      ["buildCarTransfer", (a) => buildCarTransfer({ ...a, priorEra: "protected" })],
    ];
    const policy = (f: () => unknown): PolicyErrorCode | undefined => {
      try {
        f();
      } catch (e) {
        expect(e).toBeInstanceOf(PolicyError);
        return (e as PolicyError).code;
      }
      return undefined;
    };

    it.each(both)("%s: a deleted car (the head is its tombstone) is DeactivatedError", (_n, build) => {
      expect(() => build({ ...moveArgs, head: signedVector("car-tombstone-soft") })).toThrow(DeactivatedError);
    });

    it.each(both)("%s: a head with no control commitment is not a car: commitment_invalid", (_n, build) => {
      expect(policy(() => build({ ...moveArgs, head: signedVector("genesis-wallet-only") }))).toBe(
        "commitment_invalid"
      );
    });

    it.each(both)("%s: the head's own commitment, or a malformed one: commitment_invalid", (_n, build) => {
      const same = named("car-genesis-k1-custody").unsigned.controlCommitment!;
      expect(policy(() => build({ ...moveArgs, controlCommitment: same }))).toBe("commitment_invalid");
      expect(policy(() => build({ ...moveArgs, controlCommitment: "sha256:short" }))).toBe("commitment_invalid");
    });

    it.each(both)("%s: anything but one did:key custody key: rotation_locked or key_invalid", (_n, build) => {
      expect(policy(() => build({ ...moveArgs, rotationKeys: [] }))).toBe("rotation_locked");
      const key = moveArgs.rotationKeys[0]!;
      expect(policy(() => build({ ...moveArgs, rotationKeys: [key, key] }))).toBe("rotation_locked");
      expect(policy(() => build({ ...moveArgs, rotationKeys: ["did:key:zNope"] }))).toBe("key_invalid");
    });

    it.each(both)("%s: an effectiveAt that is not RFC 3339: EncodingError time_invalid", (_n, build) => {
      for (const at of ["2026-07-01", "2026-07-01 00:00:00Z", "yesterday", "2026-13-01T00:00:00Z", ""]) {
        let err: unknown;
        try {
          build({ ...moveArgs, effectiveAt: at });
        } catch (e) {
          err = e;
        }
        expect(err, at).toBeInstanceOf(EncodingError);
        expect((err as EncodingError).code).toBe("time_invalid");
      }
    });

    it.each(both)("%s: a car that is not a did:dimo DID, and an empty prev", (_n, build) => {
      expect(() => build({ ...moveArgs, did: "did:web:car" })).toThrow(InvalidDidError);
      expect(policy(() => build({ ...moveArgs, prev: "" }))).toBe("prev_invalid");
    });

    it("buildCarMove: a head the directory would not see as the same state (methods, aliases, services) is refused", () => {
      const head = signedVector("car-genesis-k1-custody");
      expect(policy(() => buildCarMove({ ...moveArgs, head: { ...head, alsoKnownAs: ["at://x"] }, log: [head] }))).toBe(
        "aliases_not_allowed"
      );
      expect(
        policy(() =>
          buildCarMove({
            ...moveArgs,
            head: { ...head, verificationMethods: { a: moveArgs.rotationKeys[0]! } },
            log: [head],
          })
        )
      ).toBe("controlled_has_methods");
      expect(
        policy(() =>
          buildCarMove({
            ...moveArgs,
            head: { ...head, services: { s: { type: "t", endpoint: "https://x" } } },
            log: [head],
          })
        )
      ).toBe("services_not_allowed");
    });

    it("buildCarTransfer: a prior-era mode other than protected or erasable: prior_era_invalid", () => {
      expect(policy(() => buildCarTransfer({ ...moveArgs, priorEra: "Erasable" as PriorEraMode }))).toBe(
        "prior_era_invalid"
      );
      expect(policy(() => buildCarTransfer({ ...moveArgs, priorEra: undefined as unknown as PriorEraMode }))).toBe(
        "prior_era_invalid"
      );
    });
  });
});
