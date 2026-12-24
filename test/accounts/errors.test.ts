import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import * as core from "../../src/accounts/core/index.js";
import * as sdk from "../../src/accounts/index.js";

const errorClasses = (mod: Record<string, unknown>) =>
  Object.entries(mod).filter(
    ([, v]) => typeof v === "function" && (v as { prototype?: unknown }).prototype instanceof Error
  ) as [string, new (...a: never[]) => Error][];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe("error hierarchy", () => {
  it("every exported error class extends AccountSdkError", () => {
    const classes = errorClasses(sdk);
    expect(classes.map(([n]) => n).sort()).toEqual(
      [
        "AccountSdkError",
        "AccountsError",
        "CarDeleteIncompleteError",
        "CarMoveIncompleteError",
        "CarsActiveError",
        "ClockSkewError",
        "DeactivatedError",
        "DeleteHeadMovedError",
        "DeleteIncompleteError",
        "DidExistsError",
        "DidNotFoundError",
        "DirectoryIntegrityError",
        "DirectoryRejectedError",
        "DirectoryUnavailableError",
        "EncodingError",
        "GasProxyError",
        "HeadMovedError",
        "InvalidAppProfileError",
        "InvalidDidError",
        "InvalidSignInCodeError",
        "KeyNotAllowedError",
        "LinkRequiredError",
        "NetworkError",
        "NoAccountError",
        "NoPhoneAccountError",
        "OrgHostError",
        "PolicyError",
        "ProvidersExhaustedError",
        "RemovePhoneFirstError",
        "SignerError",
        "SigninError",
        "SignInTokenError",
        "SoleOrgAdminError",
        "SponsorshipError",
        "SummaryGrantNotRevokedError",
        "TurnkeyError",
        "UnexpectedDidStateError",
        "UsageError",
        "UserOperationPendingError",
        "UserOperationRevertedError",
        "UserOperationUnknownError",
      ].sort()
    );
    for (const [name, cls] of classes) {
      expect(cls === sdk.AccountSdkError || cls.prototype instanceof sdk.AccountSdkError, name).toBe(true);
    }
  });

  it("core errors are the same classes in both entry points", () => {
    for (const [name, cls] of errorClasses(core)) {
      expect((sdk as Record<string, unknown>)[name], name).toBe(cls);
    }
  });

  it("instances carry a code and their own name", () => {
    const cases: [Error & { code: string }, string, string][] = [
      [new sdk.HeadMovedError(), "HeadMovedError", "head_moved"],
      [new sdk.DeactivatedError("d"), "DeactivatedError", "did_deactivated"],
      [new sdk.NetworkError("accounts", new TypeError("x")), "NetworkError", "network_error"],
      [new sdk.DirectoryIntegrityError("d", "m"), "DirectoryIntegrityError", "directory_integrity"],
      [new sdk.SigninError("invalid_grant", "x", 401), "SigninError", "invalid_grant"],
      [
        new sdk.KeyNotAllowedError("approve needs a rotation key", 403, "signing"),
        "KeyNotAllowedError",
        "key_not_allowed",
      ],
      [new sdk.AccountsError("did_taken", 409, "x"), "AccountsError", "did_taken"],
      [new sdk.NoPhoneAccountError("x"), "NoPhoneAccountError", "not_found"],
      [new sdk.LinkRequiredError(409, "x"), "LinkRequiredError", "link_required"],
      [new sdk.RemovePhoneFirstError(409, "x"), "RemovePhoneFirstError", "remove_phone_first"],
      [
        new sdk.SoleOrgAdminError(409, "x", ["did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa"]),
        "SoleOrgAdminError",
        "sole_org_admin",
      ],
      [new sdk.UsageError("scope_missing", "x"), "UsageError", "scope_missing"],
      [new sdk.TurnkeyError("no_signature", "x"), "TurnkeyError", "no_signature"],
      [new sdk.SignerError("x"), "SignerError", "signer_failed"],
      [new sdk.ClockSkewError(2 * 86_400_000), "ClockSkewError", "clock_skew"],
      [new sdk.InvalidAppProfileError("x"), "InvalidAppProfileError", "app_profile_invalid"],
      [new sdk.InvalidSignInCodeError("x"), "InvalidSignInCodeError", "sign_in_code_invalid"],
      [new sdk.SignInTokenError("key_mismatch", "x"), "SignInTokenError", "key_mismatch"],
      [
        new sdk.UnexpectedDidStateError("d", { unexpectedKeys: {}, rotationKeys: [], operations: 2 }),
        "UnexpectedDidStateError",
        "did_unexpected_state",
      ],
      [new sdk.GasProxyError(403, "alchemy"), "GasProxyError", "proxy_forbidden"],
      [new sdk.ProvidersExhaustedError([new Error("a")]), "ProvidersExhaustedError", "providers_exhausted"],
      [
        new sdk.UserOperationRevertedError("0x1", "alchemy", "r"),
        "UserOperationRevertedError",
        "user_operation_reverted",
      ],
      [
        new sdk.UserOperationUnknownError("0x1", "alchemy", 7n, new Error("x")),
        "UserOperationUnknownError",
        "user_operation_unknown",
      ],
    ];
    for (const [e, name, code] of cases) {
      expect(e).toBeInstanceOf(sdk.AccountSdkError);
      expect(e.name).toBe(name);
      expect(e.code).toBe(code);
    }
  });

  describe("AccountsError.fromResponse Retry-After", () => {
    const res = (retryAfter?: string) =>
      new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow" } }), {
        status: 429,
        headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      });

    it("parses integer seconds", async () => {
      const e = await sdk.AccountsError.fromResponse(res("30"));
      expect(e).toMatchObject({
        code: "rate_limited",
        status: 429,
        retryAfterSeconds: 30,
      });
    });

    it.each([undefined, "Wed, 21 Oct 2026 07:28:00 GMT", "-5", "1.5", "abc", ""])("ignores %s", async (h) => {
      const e = await sdk.AccountsError.fromResponse(res(h));
      expect(e.retryAfterSeconds).toBeUndefined();
    });
  });

  describe("AccountsError.fromResponse details", () => {
    const read = (body: unknown, secrets?: string[]) =>
      sdk.AccountsError.fromResponse(new Response(JSON.stringify(body), { status: 409 }), secrets);

    it("holds the envelope's fields beside code and message", async () => {
      const e = await read({ error: { code: "has_other_phone", message: "x", last2: "42" }, beside: 1 });
      expect(e.details).toEqual({ last2: "42" });
    });

    it.each([[{ error: { code: "conflict", message: "x" } }], [{ error: "conflict" }], [{}], [null], ["text"]])(
      "is absent for %j",
      async (body) => {
        expect((await read(body)).details).toBeUndefined();
      }
    );

    it("takes the given secrets out of the message and every field, not out of the code", async () => {
      const e = await read(
        {
          error: {
            code: "has_other_phone",
            message: "saw 4938",
            last2: "42",
            deep: [{ code: "is 4938 it", "4938": 1 }],
          },
        },
        ["4938", "phone", ""]
      );
      expect(e.code).toBe("has_other_phone");
      expect(e.message).toBe("has_other_phone: saw [removed]");
      expect(e.details).toEqual({ last2: "42", deep: [{ code: "is [removed] it", "[removed]": 1 }] });
    });

    it("leaves the details out when a secret is a bare number in them", async () => {
      const e = await read({ error: { code: "conflict", message: "x", seen: 4938 } }, ["4938"]);
      expect(e).toMatchObject({ code: "conflict", message: "conflict: x" });
      expect(e.details).toBeUndefined();
    });
  });

  it("src throws no plain Error or AggregateError", () => {
    const offenders = files(join(__dirname, "../../src/accounts"))
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /new (Error|AggregateError|TypeError)\(/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  // Apps bundle ./accounts for browsers, which have no Node globals: a bare Buffer
  // throws a ReferenceError there that tests under Node never see.
  it("src never uses Node's global Buffer", () => {
    const offenders = files(join(__dirname, "../../src/accounts"))
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /(?<![\w$.])Buffer\s*[.(]/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
