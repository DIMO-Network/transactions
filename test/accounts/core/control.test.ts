import { describe, expect, it } from "vitest";

import {
  controlCommitment,
  EncodingError,
  newControlSalt,
  verifyControlOpening,
} from "../../../src/accounts/core/index.js";
import vectors from "../fixtures/control.json";

type Opening = { controller: string; era: number; salt: string };
const cases = vectors.cases as unknown as { name: string; opening: Opening; commitment: string }[];
// era 2^64-1 is not a safe integer, so the number API refuses it.
const usable = cases.filter((c) => Number.isSafeInteger(c.opening.era));

describe("controlCommitment", () => {
  it("covers the vectors", () => {
    expect(cases.length).toBeGreaterThanOrEqual(6);
    expect(usable.length).toBe(cases.length - 1);
  });

  it.each(usable)("matches Go Commit: $name", (c) => {
    expect(controlCommitment(c.opening)).toBe(c.commitment);
    expect(verifyControlOpening(c.commitment, c.opening)).toBe(true);
  });

  it.each(usable)("fails verification when a salt byte flips: $name", (c) => {
    const salt = c.opening.salt;
    const flipped = (salt[0] === "A" ? "B" : "A") + salt.slice(1);
    expect(verifyControlOpening(c.commitment, { ...c.opening, salt: flipped })).toBe(false);
  });

  it("refuses era max u64 (not a safe integer)", () => {
    const c = cases.find((x) => x.name === "era-max-u64")!;
    expect(() => controlCommitment({ ...c.opening, era: Number.MAX_SAFE_INTEGER + 1 })).toThrow(EncodingError);
  });

  it("refuses bad openings", () => {
    const o = usable[0]!.opening;
    expect(() => controlCommitment({ ...o, controller: "" })).toThrow(EncodingError);
    expect(() => controlCommitment({ ...o, salt: "AAAA" })).toThrow(EncodingError);
    expect(() => controlCommitment({ ...o, salt: "!!!" })).toThrow(EncodingError);
    expect(() => controlCommitment({ ...o, era: -1 })).toThrow(EncodingError);
    expect(() => controlCommitment({ ...o, era: 1.5 })).toThrow(EncodingError);
  });

  it("verify is false (not a throw) for a malformed commitment or opening", () => {
    const o = usable[0]!.opening;
    expect(verifyControlOpening("nope", o)).toBe(false);
    expect(verifyControlOpening(usable[0]!.commitment, { ...o, controller: "" })).toBe(false);
  });
});

describe("newControlSalt", () => {
  it("is 32 random bytes, base64url without padding", () => {
    const a = newControlSalt();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newControlSalt()).not.toBe(a);
    expect(() => controlCommitment({ controller: "c", era: 0, salt: a })).not.toThrow();
  });
});
