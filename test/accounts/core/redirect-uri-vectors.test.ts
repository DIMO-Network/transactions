import { describe, expect, it } from "vitest";

import { validateRedirectUri } from "../../../src/accounts/core/index.js";
import vectors from "../../fixtures/redirect-uris.json";

// test/fixtures/redirect-uris.json is shared verbatim with did-directory
// (pkg/app/testdata/redirect_uris.json); both sides must give the same answer for every case.

/** The generated cases, built here by name; the fixture's build text is documentation only. */
const GENERATED: Record<string, () => string> = {
  "513 bytes": () => "https://fleet.example/" + "a".repeat(491),
  "512 bytes": () => "https://fleet.example/" + "a".repeat(490),
  "host of 254 chars": () => "https://" + ("a".repeat(63) + ".").repeat(3) + "a".repeat(62) + "/",
  "host of 253 chars": () => "https://" + ("a".repeat(63) + ".").repeat(3) + "a".repeat(61) + "/",
};

describe("redirect URI shared vectors", () => {
  for (const uri of vectors.accept) {
    it(`accepts ${JSON.stringify(uri)}`, () => expect(validateRedirectUri(uri)).toBeNull());
  }
  for (const uri of vectors.refuse) {
    it(`refuses ${JSON.stringify(uri)}`, () => expect(validateRedirectUri(uri)).toEqual(expect.any(String)));
  }
  for (const c of vectors.generated) {
    it(`generated: ${c.name}`, () => {
      const uri = GENERATED[c.name]!();
      const got = validateRedirectUri(uri);
      if (c.expect === "accept") expect(got).toBeNull();
      else expect(got).toEqual(expect.any(String));
    });
  }

  it("builds the generated cases to the lengths their names say", () => {
    expect(Object.keys(GENERATED).sort()).toEqual(vectors.generated.map((c) => c.name).sort());
    const by = (n: string) => GENERATED[n]!();
    expect(by("513 bytes").length).toBe(513);
    expect(by("512 bytes").length).toBe(512);
    expect(by("host of 254 chars").slice(8, -1).length).toBe(254);
    expect(by("host of 253 chars").slice(8, -1).length).toBe(253);
  });
});
