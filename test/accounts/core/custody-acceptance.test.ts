import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vitest";

import {
  CUSTODY_ACCEPTANCE_HEADER,
  type CustodyAcceptanceFields,
  custodyAcceptanceText,
  didKeyFromCompressed,
  PolicyError,
  signCustodyAcceptance,
  verifyCustodyAcceptance,
  verifyOpSignature,
} from "../../../src/accounts/core/index.js";
import type { Signer } from "../../../src/accounts/signers/types.js";
import { k1Signer, vector } from "../helpers.js";

const CAR = vector("car-genesis-k1-custody").did;
const TO = vector("genesis-wallet-k1-signing-alias").did;
const COMMITMENT = vector("car-move").unsigned.controlCommitment!;

const move: CustodyAcceptanceFields = { car: CAR, to: TO, era: 0, kind: "move", commitment: COMMITMENT };
const transfer: CustodyAcceptanceFields = {
  car: CAR,
  to: vector("genesis-wallet-r1-signing").did,
  era: 1,
  kind: "transfer",
  commitment: vector("car-transfer").unsigned.controlCommitment!,
};

/** The new custody key (the vectors' moved custody key, 0xaa..aa). */
const custody = k1Signer("aa".repeat(32));

/** A P-256 Signer: r||s over SHA-256 of the payload, as Turnkey's and WebCrypto's are. */
function p256Signer(privHex: string): Signer {
  const priv = hexToBytes(privHex);
  return {
    didKey: didKeyFromCompressed("p256", p256.getPublicKey(priv, true)),
    sign: async (payload) => base64urlnopad.encode(p256.sign(sha256(payload), priv, { prehash: false })),
  };
}

describe("custodyAcceptanceText: v2, which binds the kind and the commitment", () => {
  it("is the header and five lines, joined by \\n, with no trailing newline", () => {
    expect(CUSTODY_ACCEPTANCE_HEADER).toBe("DIMO custody acceptance v2");
    expect(custodyAcceptanceText(move)).toBe(
      `DIMO custody acceptance v2\nCar: ${CAR}\nTo: ${TO}\nEra: 0\nKind: move\nCommitment: ${COMMITMENT}`
    );
    expect(custodyAcceptanceText(transfer)).toBe(
      [
        "DIMO custody acceptance v2",
        `Car: ${CAR}`,
        `To: ${transfer.to}`,
        "Era: 1",
        "Kind: transfer",
        `Commitment: ${transfer.commitment}`,
      ].join("\n")
    );
  });

  const bad: [string, Partial<CustodyAcceptanceFields> | Record<string, unknown>][] = [
    ["a car that is not a did:dimo DID", { car: "did:web:car" }],
    ["a car with a line of its own after it", { car: `${CAR}\nKind: transfer` }],
    ["a to that is not a did:dimo DID", { to: "alice" }],
    ["a to with a line of its own after it", { to: `${TO}\nEra: 9` }],
    ["a negative era", { era: -1 }],
    ["a fractional era", { era: 1.5 }],
    ["an era past 2^53", { era: 2 ** 53 }],
    ["an era as a string", { era: "1" }],
    ["another kind", { kind: "sale" }],
    ["a malformed commitment", { commitment: "sha256:short" }],
    ["a commitment with a line of its own after it", { commitment: `${COMMITMENT}\nX: y` }],
  ];

  it.each(bad)("refuses %s: PolicyError custody_acceptance_invalid", (_what, patch) => {
    let err: unknown;
    try {
      custodyAcceptanceText({ ...move, ...patch } as CustodyAcceptanceFields);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PolicyError);
    expect((err as PolicyError).code).toBe("custody_acceptance_invalid");
  });
});

/**
 * dimocli's TestCustodyAcceptanceV2_Text (did-directory cmd/dimocli/custody_test.go) pins
 * custodyAcceptanceV2, which is fmt.Sprintf("%s\nCar: %s\nTo: %s\nEra: %d\nKind: %s\nCommitment: %s",
 * "DIMO custody acceptance v2", car, to, era, kind, commitment), for era 7 kind move and era 8 kind
 * transfer. Go's test uses placeholders the SDK refuses (did:dimo:car1, did:dimo:buyer, c1:abc), so
 * these are the same two cases with a real car, controller and commitment, the expected strings
 * written out as Go's are.
 */
describe("custodyAcceptanceText is dimocli's custodyAcceptanceV2, byte for byte", () => {
  it("era 7, kind move; era 8, kind transfer (TestCustodyAcceptanceV2_Text with valid fields)", () => {
    expect(CAR).toBe("did:dimo:kywzyh2cydvybgcx3pevq3hm");
    expect(TO).toBe("did:dimo:5kvbrkhs3bts635gsdf7epzl");
    expect(COMMITMENT).toBe("sha256:bisxin1rCmVbgZdQwu4_3EQhlpgwy4z1UNft5xpoECE");
    expect(custodyAcceptanceText({ car: CAR, to: TO, era: 7, kind: "move", commitment: COMMITMENT })).toBe(
      "DIMO custody acceptance v2\nCar: did:dimo:kywzyh2cydvybgcx3pevq3hm\nTo: did:dimo:5kvbrkhs3bts635gsdf7epzl\nEra: 7\nKind: move\nCommitment: sha256:bisxin1rCmVbgZdQwu4_3EQhlpgwy4z1UNft5xpoECE"
    );
    expect(custodyAcceptanceText({ car: CAR, to: TO, era: 8, kind: "transfer", commitment: COMMITMENT })).toBe(
      "DIMO custody acceptance v2\nCar: did:dimo:kywzyh2cydvybgcx3pevq3hm\nTo: did:dimo:5kvbrkhs3bts635gsdf7epzl\nEra: 8\nKind: transfer\nCommitment: sha256:bisxin1rCmVbgZdQwu4_3EQhlpgwy4z1UNft5xpoECE"
    );
  });

  it("matches Go's format string for any fields (Sprintf with %s and %d)", () => {
    const sprintf = (format: string, ...args: (string | number)[]) => {
      let i = 0;
      return format.replace(/%[sd]/g, () => String(args[i++]));
    };
    const GO_FORMAT = "%s\nCar: %s\nTo: %s\nEra: %d\nKind: %s\nCommitment: %s";
    for (const f of [move, transfer, { ...move, era: 7 }, { ...transfer, era: 8 }]) {
      expect(custodyAcceptanceText(f)).toBe(
        sprintf(GO_FORMAT, "DIMO custody acceptance v2", f.car, f.to, f.era, f.kind, f.commitment)
      );
    }
  });

  it("refuses Go's own placeholders: neither did:dimo:car1 nor c1:abc is well-formed", () => {
    for (const f of [
      { ...move, car: "did:dimo:car1" },
      { ...move, to: "did:dimo:buyer" },
      { ...move, commitment: "c1:abc" },
    ]) {
      expect(() => custodyAcceptanceText(f)).toThrow(PolicyError);
    }
  });
});

describe("signCustodyAcceptance and verifyCustodyAcceptance", () => {
  it("signs like v1: base64url r||s over SHA-256 of the UTF-8 text, by the new custody key", async () => {
    const proof = await signCustodyAcceptance(custody, move);
    expect(custody.sign).toHaveBeenCalledWith(utf8ToBytes(custodyAcceptanceText(move)));
    // RFC 6979: the same signature as signing the text's digest directly with the key.
    const direct = secp256k1.sign(sha256(utf8ToBytes(custodyAcceptanceText(move))), hexToBytes("aa".repeat(32)), {
      prehash: false,
    });
    expect(proof).toBe(base64urlnopad.encode(direct));
    expect(verifyOpSignature(utf8ToBytes(custodyAcceptanceText(move)), proof, custody.didKey)).toBe(true);
  });

  it("round-trips for secp256k1 and P-256 custody keys", async () => {
    expect(await verifyCustodyAcceptance(move, custody.didKey, await signCustodyAcceptance(custody, move))).toBe(true);
    const p = p256Signer("22".repeat(32));
    expect(await verifyCustodyAcceptance(transfer, p.didKey, await signCustodyAcceptance(p, transfer))).toBe(true);
  });

  it("refuses the proof for any other field: a changed commitment, kind, era, car or controller", async () => {
    const proof = await signCustodyAcceptance(custody, move);
    const changed: Partial<CustodyAcceptanceFields>[] = [
      { commitment: vector("car-transfer-move").unsigned.controlCommitment! },
      { kind: "transfer" },
      { era: 1 },
      { car: vector("genesis-wallet-only").did },
      { to: vector("genesis-wallet-r1-signing").did },
    ];
    for (const patch of changed) {
      expect(await verifyCustodyAcceptance({ ...move, ...patch }, custody.didKey, proof), JSON.stringify(patch)).toBe(
        false
      );
    }
  });

  it("refuses another key, a v1 proof of the same car, controller and era, and a malformed proof, without throwing", async () => {
    const proof = await signCustodyAcceptance(custody, move);
    expect(await verifyCustodyAcceptance(move, k1Signer("ab".repeat(32)).didKey, proof)).toBe(false);
    const v1 = await custody.sign(utf8ToBytes(`DIMO custody acceptance v1\nCar: ${CAR}\nTo: ${TO}\nEra: 0`));
    expect(await verifyCustodyAcceptance(move, custody.didKey, v1)).toBe(false);
    expect(await verifyCustodyAcceptance(move, custody.didKey, "not base64url!")).toBe(false);
    expect(await verifyCustodyAcceptance(move, custody.didKey, "")).toBe(false);
    expect(await verifyCustodyAcceptance(move, "did:key:zNope", proof)).toBe(false);
  });

  it("verify is false, never a throw, for fields the text refuses; sign refuses them before signing", async () => {
    const proof = await signCustodyAcceptance(custody, move);
    custody.sign.mockClear();
    const odd = { ...move, kind: "sale" } as unknown as CustodyAcceptanceFields;
    expect(await verifyCustodyAcceptance(odd, custody.didKey, proof)).toBe(false);
    await expect(signCustodyAcceptance(custody, odd)).rejects.toMatchObject({ code: "custody_acceptance_invalid" });
    expect(custody.sign).not.toHaveBeenCalled();
  });
});
