import { describe, expect, it } from "vitest";

import {
  assertCarDid,
  buildCarGenesis,
  buildCarTombstone,
  computeCid,
  DELETE_SERVICE_ID,
  DELETE_SERVICE_TYPE,
  deriveDid,
  encodeOperationCbor,
  encodeSigningPayload,
  EncodingError,
  PolicyError,
  type PolicyErrorCode,
  rfc3339Seconds,
  type UnsignedOperation,
} from "../../../src/accounts/core/index.js";
import vectors from "../fixtures/did-ops.json";

type Case = {
  name: string;
  unsigned: UnsignedOperation;
  payloadHex: string;
  cborHex: string;
  did: string;
  cid: string;
  signerDidKey: string;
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
