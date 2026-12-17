import { describe, expect, it } from "vitest";

import {
  assertPersonDid,
  buildAddKey,
  buildGenesis,
  buildPersonOrgHostUpdate,
  buildPersonOrgKeyUpdate,
  computeCid,
  encodeSigningPayload,
  PolicyError,
  type UnsignedOperation,
  verifyOpSignature,
} from "../../../src/accounts/core/index.js";
import { vector } from "../helpers.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const genesis = vector("genesis-wallet-only");
const hostCase = vector("person-update-add-org-host");
const keyCase = vector("person-update-add-dimo-org");
const WALLET = genesis.unsigned.rotationKeys[0]!;
const HOST = hostCase.unsigned.services.dimo_org_host!.endpoint;
const DIMO_ORG = keyCase.unsigned.verificationMethods.dimo_org!;
const K1 = vector("genesis-wallet-k1-signing-alias").unsigned.verificationMethods.signing!;

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return (e as PolicyError).code;
  }
  return undefined;
};
const withService = (svc: unknown, name = "dimo_org_host"): UnsignedOperation => ({
  ...hostCase.unsigned,
  services: { [name]: svc as { type: string; endpoint: string } },
});

describe("person repository vectors", () => {
  it("buildPersonOrgHostUpdate reproduces person-update-add-org-host", () => {
    const op = buildPersonOrgHostUpdate(genesis.unsigned, genesis.cid, HOST);
    expect(op).toEqual(hostCase.unsigned);
    expect(hex(encodeSigningPayload(op))).toBe(hostCase.payloadHex);
    expect(computeCid(op)).toBe(hostCase.cid);
    expect(verifyOpSignature(encodeSigningPayload(op), hostCase.sig, hostCase.signerDidKey)).toBe(true);
  });
  it("buildPersonOrgKeyUpdate reproduces person-update-add-dimo-org", () => {
    const op = buildPersonOrgKeyUpdate(hostCase.unsigned, hostCase.cid, DIMO_ORG);
    expect(op).toEqual(keyCase.unsigned);
    expect(hex(encodeSigningPayload(op))).toBe(keyCase.payloadHex);
    expect(computeCid(op)).toBe(keyCase.cid);
    expect(verifyOpSignature(encodeSigningPayload(op), keyCase.sig, keyCase.signerDidKey)).toBe(true);
  });
});

describe("buildPersonOrgHostUpdate", () => {
  it("is idempotent for the same host", () => {
    const op = buildPersonOrgHostUpdate(hostCase.unsigned, hostCase.cid, HOST);
    expect(op).toEqual({ ...hostCase.unsigned, prev: hostCase.cid });
  });
  it("service_conflict for a different host", () => {
    expect(codeOf(() => buildPersonOrgHostUpdate(hostCase.unsigned, hostCase.cid, "https://other.example.com"))).toBe(
      "service_conflict"
    );
  });
  it("service_invalid for a disallowed url", () => {
    expect(codeOf(() => buildPersonOrgHostUpdate(genesis.unsigned, genesis.cid, "http://example.com"))).toBe(
      "service_invalid"
    );
  });
});

describe("buildPersonOrgKeyUpdate", () => {
  it("is idempotent for the same key", () => {
    expect(buildPersonOrgKeyUpdate(keyCase.unsigned, keyCase.cid, DIMO_ORG)).toEqual({
      ...keyCase.unsigned,
      prev: keyCase.cid,
    });
  });
  it("fragment_invalid when dimo_org exists with a different key", () => {
    expect(codeOf(() => buildPersonOrgKeyUpdate(keyCase.unsigned, keyCase.cid, K1))).toBe("fragment_invalid");
  });
  it("fragment_not_allowed for a secp256k1 key", () => {
    expect(codeOf(() => buildPersonOrgKeyUpdate(hostCase.unsigned, hostCase.cid, K1))).toBe("fragment_not_allowed");
  });
});

describe("assertPersonDid with { repository: true }", () => {
  it("accepts both vector heads", () => {
    expect(() => assertPersonDid(hostCase.unsigned, WALLET, { repository: true })).not.toThrow();
    expect(() => assertPersonDid(keyCase.unsigned, WALLET, { repository: true })).not.toThrow();
    expect(() => assertPersonDid(genesis.unsigned, WALLET, { repository: true })).not.toThrow();
  });
  it("stays strict without the option", () => {
    expect(codeOf(() => assertPersonDid(hostCase.unsigned, WALLET))).toBe("services_not_allowed");
    expect(codeOf(() => assertPersonDid(keyCase.unsigned, WALLET))).toBe("fragment_reserved");
    expect(codeOf(() => assertPersonDid(hostCase.unsigned, WALLET, {}))).toBe("services_not_allowed");
    expect(codeOf(() => assertPersonDid(hostCase.unsigned, WALLET, { repository: false }))).toBe(
      "services_not_allowed"
    );
  });
  it("buildGenesis stays strict", () => {
    expect(() => buildGenesis({ walletKey: WALLET })).not.toThrow();
  });
  it("services_not_allowed for any other service", () => {
    const svc = { type: "DimoOrgHost", endpoint: HOST };
    expect(codeOf(() => assertPersonDid(withService(svc, "other"), WALLET, { repository: true }))).toBe(
      "services_not_allowed"
    );
    expect(
      codeOf(() =>
        assertPersonDid({ ...hostCase.unsigned, services: { dimo_org_host: svc, other: svc } }, WALLET, {
          repository: true,
        })
      )
    ).toBe("services_not_allowed");
  });
  it("service_invalid for a wrong type", () => {
    expect(
      codeOf(() => assertPersonDid(withService({ type: "Nope", endpoint: HOST }), WALLET, { repository: true }))
    ).toBe("service_invalid");
  });
  it("service_invalid for a disallowed endpoint", () => {
    expect(
      codeOf(() =>
        assertPersonDid(withService({ type: "DimoOrgHost", endpoint: "http://example.com" }), WALLET, {
          repository: true,
        })
      )
    ).toBe("service_invalid");
  });
  it("fragment_not_allowed for a secp256k1 dimo_org", () => {
    const op = { ...genesis.unsigned, verificationMethods: { ...genesis.unsigned.verificationMethods, dimo_org: K1 } };
    expect(codeOf(() => assertPersonDid(op, WALLET, { repository: true }))).toBe("fragment_not_allowed");
  });
  it("buildAddKey on the dimo_org head succeeds and keeps the repository", () => {
    const { op } = buildAddKey(keyCase.unsigned, keyCase.cid, K1);
    expect(op.services).toEqual(keyCase.unsigned.services);
    expect(op.verificationMethods.dimo_org).toBe(DIMO_ORG);
    expect(op.verificationMethods.signing).toBe(K1);
  });
});
