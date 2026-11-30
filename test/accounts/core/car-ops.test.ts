import { describe, expect, it } from "vitest";

import {
  assertCarDid,
  buildCarGenesis,
  computeCid,
  deriveDid,
  encodeOperationCbor,
  encodeSigningPayload,
  PolicyError,
  type PolicyErrorCode,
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
