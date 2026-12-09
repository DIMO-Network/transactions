import { describe, expect, it } from "vitest";

import { validateRedirectUri } from "../../../src/accounts/core/index.js";
import vectors from "../../fixtures/redirect-uris.json";

// test/fixtures/redirect-uris.json is shared verbatim with did-directory
// (pkg/app/testdata/redirect_uris.json); both sides must give the same answer for every case.

/** Evaluates a vector's Python-style `build` expression: "s" * n and ( ... ) * n. */
function build(expr: string): string {
  const js = expr.replace(/"([^"]*)" \* (\d+)/g, '"$1".repeat($2)').replace(/\) \* (\d+)/g, ").repeat($1)");
  return new Function(`return ${js};`)() as string;
}

describe("redirect URI shared vectors", () => {
  for (const uri of vectors.accept) {
    it(`accepts ${JSON.stringify(uri)}`, () => expect(validateRedirectUri(uri)).toBeNull());
  }
  for (const uri of vectors.refuse) {
    it(`refuses ${JSON.stringify(uri)}`, () => expect(validateRedirectUri(uri)).toEqual(expect.any(String)));
  }
  for (const c of vectors.generated) {
    it(`generated: ${c.name}`, () => {
      const uri = build(c.build);
      const got = validateRedirectUri(uri);
      if (c.expect === "accept") expect(got).toBeNull();
      else expect(got).toEqual(expect.any(String));
    });
  }

  it("builds the generated cases to the lengths their names say", () => {
    const by = (n: string) => build(vectors.generated.find((c) => c.name === n)!.build);
    expect(by("513 bytes").length).toBe(513);
    expect(by("512 bytes").length).toBe(512);
    expect(by("host of 254 chars").slice(8, -1).length).toBe(254);
    expect(by("host of 253 chars").slice(8, -1).length).toBe(253);
  });
});
