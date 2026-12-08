import { TurnkeyClient } from "@turnkey/http";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  deleteAccount,
  DeleteHeadMovedError,
  DeleteIncompleteError,
  type PendingDeletion,
  resumeDelete,
} from "../../../src/accounts/account/delete.js";
import type { StampedRequest } from "../../../src/accounts/account/session-account.js";
import { generateDpopKey } from "../../../src/accounts/auth/dpop.js";
import type { Session } from "../../../src/accounts/auth/signin.js";
import { VEHICLE_CONTROL } from "../../../src/accounts/cars/index.js";
import {
  buildCarGenesis,
  buildCarTombstone,
  buildPersonOrgHostUpdate,
  buildSetAliases,
  computeCid,
  controlCommitment,
  deriveDid,
  encodeSigningPayload,
  ethAddressFromDidKey,
  type Operation,
  toChecksumAddress,
  type UnsignedOperation,
  verifyOpSignature,
} from "../../../src/accounts/core/index.js";
import { DirectoryClient } from "../../../src/accounts/directory/client.js";
import {
  AccountsError,
  CarsActiveError,
  DeactivatedError,
  DirectoryRejectedError,
  HeadMovedError,
  NetworkError,
  SoleOrgAdminError,
  TurnkeyError,
  UsageError,
} from "../../../src/accounts/errors.js";
import type { OrgHostClient } from "../../../src/accounts/orghost/client.js";
import { fakeOrgHost, HOST } from "../cars/fakes.js";
import {
  cfgFor,
  FakeDirectory,
  type Handler,
  json,
  k1Signer,
  router,
  signedVector,
  vector,
  VECTOR_CAR_SALT,
} from "../helpers.js";

afterEach(() => vi.unstubAllGlobals());

const ACCOUNTS = "https://accounts.test";
const TURNKEY = "https://api.turnkey.test";
const DELETE_PATH = "/public/v1/submit/delete_sub_organization";
const SUB = "sub-org-1";
const OTHER_SUB = "org-root-sub-org";
const OTHER_WALLET = toChecksumAddress("0x" + "cd".repeat(20));

interface DeleteActivity {
  type: string;
  timestampMs: string;
  organizationId: string;
  parameters: { deleteWithoutExport: boolean };
}

const withRetryAfter = (res: Response, seconds: string): Response => {
  res.headers.set("retry-after", seconds);
  return res;
};

async function setup(
  opts: {
    scopes?: string[];
    accounts?: Handler;
    clockOffsetMs?: number;
  } = {}
) {
  const order: string[] = [];
  const dir = new FakeDirectory();
  const owner = k1Signer();
  const did = await dir.seedGenesis(owner);
  const wallet = k1Signer();
  const realSign = wallet.sign.getMockImplementation()!;
  wallet.sign.mockImplementation(async (p: Uint8Array) => {
    order.push("sign");
    return realSign(p);
  });
  const accounts = vi.fn<Handler>(opts.accounts ?? (async () => new Response(null, { status: 204 })));
  const fetchImpl = router({
    [dir.base]: async (url, init) => {
      order.push(init.method === "POST" ? "submit" : url.endsWith("/log/audit") ? "audit" : "resolve");
      return dir.fetch(url, init);
    },
    [ACCOUNTS]: async (url, init) => {
      order.push("accounts");
      return accounts(url, init);
    },
  });
  const cfg = cfgFor({
    accountsUrl: ACCOUNTS + "/",
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  // The user's stamper: each stamp is distinct, so a re-stamp is visible.
  let stamps = 0;
  const stampDeleteSubOrganization = vi.fn(async (input: DeleteActivity) => {
    order.push("stamp");
    stamps++;
    return {
      url: TURNKEY + DELETE_PATH,
      body: JSON.stringify(input),
      stamp: { stampHeaderName: "X-Stamp-Webauthn", stampHeaderValue: `user-stamp-${stamps}` },
    };
  });
  // SUB holds the wallet; OTHER_SUB (say, an org root the same stamper can reach) does not.
  const walletAccounts: Record<string, { addressFormat: string; address: string; path: string }[]> = {
    [SUB]: [
      {
        addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        address: ethAddressFromDidKey(wallet.didKey),
        path: "m/44'/60'/0'/0/0",
      },
    ],
    [OTHER_SUB]: [{ addressFormat: "ADDRESS_FORMAT_ETHEREUM", address: OTHER_WALLET, path: "m/44'/60'/0'/0/0" }],
  };
  const getWalletAccounts = vi.fn(async ({ organizationId }: { organizationId: string }) => {
    order.push("wallets");
    return { accounts: walletAccounts[organizationId] ?? [] };
  });
  const turnkey = { stampDeleteSubOrganization, getWalletAccounts } as unknown as TurnkeyClient;
  const session: Session = {
    did,
    token: "tok",
    expiresAt: new Date(Date.now() + 60_000),
    dpopKey: await generateDpopKey(),
    scopes: opts.scopes ?? ["read", "approve"],
    ...(opts.clockOffsetMs !== undefined ? { clockOffsetMs: opts.clockOffsetMs } : {}),
  };
  const args = (deleteWithoutExport = false) =>
    [
      cfg,
      {
        session,
        wallet,
        turnkeyWithUserStamper: turnkey,
        subOrganizationId: SUB,
        deleteWithoutExport,
      },
    ] as const;
  const tombstoned = () => dir.head(did).operation.type === "plc_tombstone";
  /** The signed request each DELETE /me carried, in order. */
  const sentDeletions = (): StampedRequest[] =>
    accounts.mock.calls.map(([, init]) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["signedDeleteSubOrganizationRequest"]);
      return body.signedDeleteSubOrganizationRequest as StampedRequest;
    });
  const activity = (signed: StampedRequest): DeleteActivity => JSON.parse(signed.body) as DeleteActivity;
  return {
    order,
    dir,
    did,
    owner,
    wallet,
    accounts,
    fetchImpl,
    cfg,
    turnkey,
    stampDeleteSubOrganization,
    getWalletAccounts,
    session,
    args,
    tombstoned,
    sentDeletions,
    activity,
  };
}

type S = Awaited<ReturnType<typeof setup>>;

/** A deletion stopped at DELETE /me (accounts offline): stepsDone [], then accounts answers 204. */
async function pendingBeforeAccounts(s: S): Promise<PendingDeletion> {
  s.accounts.mockImplementation(async () => {
    throw new TypeError("offline");
  });
  const err = await deleteAccount(...s.args()).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(DeleteIncompleteError);
  const pending = (err as DeleteIncompleteError).pending;
  expect(pending.stepsDone).toEqual([]);
  s.accounts.mockReset();
  s.accounts.mockImplementation(async () => new Response(null, { status: 204 }));
  s.order.length = 0;
  return pending;
}

/** A deletion stopped at the tombstone (the directory down): stepsDone ["accounts"]. */
async function pendingAfterAccounts(s: S): Promise<PendingDeletion> {
  s.dir.beforeSubmit = () => json({ error: "bad gateway" }, 502);
  const err = await deleteAccount(...s.args()).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(DeleteIncompleteError);
  const pending = (err as DeleteIncompleteError).pending;
  expect(pending.stepsDone).toEqual(["accounts"]);
  s.dir.beforeSubmit = undefined;
  s.dir.submitted.length = 0;
  s.order.length = 0;
  s.accounts.mockClear();
  s.stampDeleteSubOrganization.mockClear();
  s.wallet.sign.mockClear();
  return pending;
}

/** Another writer moves the head (an alias change signed by the wallet). */
const moveHead = (s: S) =>
  s.dir.append(s.did, s.owner, (head, cid) =>
    buildSetAliases(head, cid, ["did:ethr:137:" + toChecksumAddress("0x" + "ab".repeat(20))])
  );

describe("deleteAccount", () => {
  it("order: head, sub-org holds the wallet, sign tombstone, re-check head, stamp, DELETE /me, submit tombstone", async () => {
    const s = await setup();
    const prev = s.dir.head(s.did).cid;
    const res = await deleteAccount(...s.args());
    expect(s.order).toEqual(["audit", "wallets", "sign", "audit", "stamp", "accounts", "submit"]);
    expect(s.getWalletAccounts).toHaveBeenCalledWith({
      organizationId: SUB,
      paginationOptions: { limit: "100" },
    });
    expect(s.wallet.sign).toHaveBeenCalledTimes(1);
    const op = s.dir.submitted[0]!;
    expect(op.prev).toBe(prev);
    const { sig, ...unsigned } = op;
    expect(verifyOpSignature(encodeSigningPayload(unsigned), sig, s.wallet.didKey)).toBe(true);
    expect(res).toEqual({
      did: s.did,
      subOrganizationId: SUB,
      signedTombstone: op,
      prevCid: prev,
      stepsDone: ["accounts", "tombstone"],
      deleteWithoutExport: false,
    });
    expect(s.tombstoned()).toBe(true);
  });

  it("DELETE /me carries the user-stamped DELETE_SUB_ORGANIZATION for the sub-org, as accounts' contract has it", async () => {
    const s = await setup();
    const before = Date.now();
    await deleteAccount(...s.args());
    expect(s.stampDeleteSubOrganization).toHaveBeenCalledTimes(1);
    const [url, init] = s.accounts.mock.calls[0]!;
    expect(url).toBe(`${ACCOUNTS}/api/v2/me`);
    expect(init.method).toBe("DELETE");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("DPoP tok");
    expect(headers.get("DPoP")).toBeTruthy();
    expect(headers.get("content-type")).toBe("application/json");
    const [signed] = s.sentDeletions();
    expect(signed).toEqual({
      url: TURNKEY + DELETE_PATH,
      body: signed!.body,
      stamp: { stampHeaderName: "X-Stamp-Webauthn", stampHeaderValue: "user-stamp-1" },
    });
    const activity = s.activity(signed!);
    expect(Object.keys(activity)).toEqual(["type", "timestampMs", "organizationId", "parameters"]);
    expect(activity).toMatchObject({
      type: "ACTIVITY_TYPE_DELETE_SUB_ORGANIZATION",
      organizationId: SUB,
      parameters: { deleteWithoutExport: false },
    });
    expect(activity.timestampMs).toMatch(/^\d+$/);
    expect(Number(activity.timestampMs)).toBeGreaterThanOrEqual(before);
    expect(Number(activity.timestampMs)).toBeLessThanOrEqual(Date.now());
  });

  it("timestampMs is on dauth's clock (session.clockOffsetMs), as accounts holds it to its own within an hour", async () => {
    const offset = 50 * 60_000;
    const s = await setup({ clockOffsetMs: offset });
    const before = Date.now();
    await deleteAccount(...s.args());
    const ts = Number(s.activity(s.sentDeletions()[0]!).timestampMs);
    expect(ts).toBeGreaterThanOrEqual(before + offset);
    expect(ts).toBeLessThanOrEqual(Date.now() + offset);
  });

  it("with a real TurnkeyClient: stamped through @turnkey/http's stamp-only path, never sent to Turnkey", async () => {
    const s = await setup();
    const turnkeyFetch = vi.fn(async () => {
      throw new Error("the SDK must not call Turnkey for the deletion");
    });
    vi.stubGlobal("fetch", turnkeyFetch);
    const stamper = { stamp: vi.fn(async () => ({ stampHeaderName: "X-Stamp", stampHeaderValue: "api-key-stamp" })) };
    const client = new TurnkeyClient({ baseUrl: TURNKEY }, stamper);
    client.getWalletAccounts = s.turnkey.getWalletAccounts;
    const [cfg, opts] = s.args(true);
    await deleteAccount(cfg, { ...opts, turnkeyWithUserStamper: client });
    const [signed] = s.sentDeletions();
    expect(signed!.url).toBe(TURNKEY + DELETE_PATH);
    expect(signed!.stamp).toEqual({ stampHeaderName: "X-Stamp", stampHeaderValue: "api-key-stamp" });
    // What the stamper signed is the body accounts forwards, in JSON.stringify form.
    expect(stamper.stamp).toHaveBeenCalledWith(signed!.body);
    expect(JSON.stringify(JSON.parse(signed!.body))).toBe(signed!.body);
    expect(s.activity(signed!)).toMatchObject({
      type: "ACTIVITY_TYPE_DELETE_SUB_ORGANIZATION",
      organizationId: SUB,
      parameters: { deleteWithoutExport: true },
    });
    expect(turnkeyFetch).not.toHaveBeenCalled();
    expect(s.tombstoned()).toBe(true);
  });

  it("fails before signing when the session lacks the approve scope", async () => {
    const s = await setup({ scopes: ["read", "write"] });
    const e = await deleteAccount(...s.args()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(UsageError);
    expect((e as UsageError).code).toBe("scope_missing");
    expect(s.wallet.sign).not.toHaveBeenCalled();
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a deactivated DID before signing", async () => {
    const s = await setup();
    await deleteAccount(...s.args());
    s.wallet.sign.mockClear();
    await expect(deleteAccount(...s.args())).rejects.toBeInstanceOf(DeactivatedError);
    expect(s.wallet.sign).not.toHaveBeenCalled();
  });

  it("refuses to send the deletion when the signed tombstone does not verify", async () => {
    const s = await setup();
    // Signs a different payload: a well-formed signature that is wrong for the tombstone.
    const realSign = s.wallet.sign.getMockImplementation()!;
    s.wallet.sign.mockImplementation(async (p: Uint8Array) => realSign(new Uint8Array([...p, 1])));
    const err = await deleteAccount(...s.args()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteIncompleteError);
    expect((err as DeleteIncompleteError).code).toBe("tombstone_signature_invalid");
    expect((err as DeleteIncompleteError).pending.stepsDone).toEqual([]);
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
    expect(s.dir.submitted).toHaveLength(0);
  });

  it("head moved while the wallet signed: typed error before anything is stamped or deleted; deleteAccount again completes", async () => {
    const s = await setup();
    const realSign = s.wallet.sign.getMockImplementation()!;
    s.wallet.sign.mockImplementationOnce(async (p: Uint8Array) => {
      const sig = await realSign(p);
      await moveHead(s);
      return sig;
    });
    const err = await deleteAccount(...s.args()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteHeadMovedError);
    expect(err).toBeInstanceOf(DeleteIncompleteError);
    expect((err as DeleteHeadMovedError).code).toBe("delete_head_moved");
    expect((err as DeleteHeadMovedError).pending.stepsDone).toEqual([]);
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
    expect(s.dir.submitted).toHaveLength(0);

    const done = await deleteAccount(...s.args());
    expect(done.prevCid).not.toBe((err as DeleteHeadMovedError).pending.prevCid);
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
    expect(s.accounts).toHaveBeenCalledTimes(1);
    expect(s.tombstoned()).toBe(true);
  });

  it.each([
    [
      "a network error",
      async () => {
        throw new TypeError("fetch failed");
      },
      NetworkError,
      undefined,
    ],
    [
      "503 unavailable (Turnkey did not complete it)",
      async () => withRetryAfter(json({ error: { code: "unavailable", message: "try again shortly" } }, 503), "5"),
      AccountsError,
      5,
    ],
    [
      "a 500 without Retry-After",
      async () => json({ error: { code: "internal", message: "x" } }, 500),
      AccountsError,
      undefined,
    ],
    [
      "429 rate_limited",
      async () => withRetryAfter(json({ error: { code: "rate_limited", message: "slow down" } }, 429), "30"),
      AccountsError,
      30,
    ],
    [
      "409 conflict 'org creation in progress' with Retry-After",
      async () =>
        withRetryAfter(json({ error: { code: "conflict", message: "org creation in progress" } }, 409), "180"),
      AccountsError,
      180,
    ],
  ] as const)(
    "%s at DELETE /me: a resumable DeleteIncompleteError with stepsDone [] that keeps the tombstone",
    async (_n, accounts, causeType, retryAfter) => {
      const s = await setup({ accounts });
      const err = await deleteAccount(...s.args()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DeleteIncompleteError);
      expect(err).not.toBeInstanceOf(DeleteHeadMovedError);
      const incomplete = err as DeleteIncompleteError;
      expect(incomplete.code).toBe("delete_incomplete");
      expect(incomplete.cause).toBeInstanceOf(causeType);
      expect(incomplete.retryAfterSeconds).toBe(retryAfter);
      const pending = incomplete.pending;
      expect(pending.stepsDone).toEqual([]);
      expect(pending.signedTombstone.type).toBe("plc_tombstone");
      expect(JSON.parse(JSON.stringify(pending))).toEqual(pending);
      // The stamp is not kept: resumeDelete stamps a fresh one.
      expect(JSON.stringify(pending)).not.toContain("user-stamp");
      expect(s.dir.submitted).toHaveLength(0);

      // resume needs a session and the stamper for DELETE /me ...
      for (const opts of [{ turnkeyWithUserStamper: s.turnkey }, { session: s.session }]) {
        const missing = await resumeDelete(s.cfg, pending, opts).catch((e: unknown) => e);
        expect(missing).toBeInstanceOf(UsageError);
        expect((missing as UsageError).code).toBe("session_required");
      }
      // ... and with both, re-stamps, resends and finishes without signing again.
      s.accounts.mockImplementation(async () => new Response(null, { status: 204 }));
      s.wallet.sign.mockClear();
      const done = await resumeDelete(s.cfg, pending, {
        turnkeyWithUserStamper: s.turnkey,
        session: s.session,
      });
      expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
      expect(s.wallet.sign).not.toHaveBeenCalled();
      expect(s.stampDeleteSubOrganization).toHaveBeenCalledTimes(2);
      const sent = s.sentDeletions();
      expect(sent.at(-1)!.stamp.stampHeaderValue).toBe("user-stamp-2");
      expect(s.tombstoned()).toBe(true);
    }
  );

  it("a failed or cancelled stamp is resumable, with nothing sent", async () => {
    const s = await setup();
    s.stampDeleteSubOrganization.mockImplementationOnce(async () => {
      throw new Error("NotAllowedError: the user cancelled the passkey prompt");
    });
    const err = await deleteAccount(...s.args()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteIncompleteError);
    expect((err as DeleteIncompleteError).pending.stepsDone).toEqual([]);
    expect(s.accounts).not.toHaveBeenCalled();
    const done = await resumeDelete(s.cfg, (err as DeleteIncompleteError).pending, {
      turnkeyWithUserStamper: s.turnkey,
      session: s.session,
    });
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
  });

  it.each([
    [
      "400 invalid signed request",
      () => json({ error: { code: "bad_request", message: "invalid signed request" } }, 400),
    ],
    [
      "400 malformed body",
      () =>
        json({ error: { code: "bad_request", message: "invalid request: signedDeleteSubOrganizationRequest" } }, 400),
    ],
    [
      "400 Turnkey refused",
      () => json({ error: { code: "bad_request", message: "Could not delete the account" } }, 400),
    ],
    ["401", () => json({ error: { code: "unauthenticated", message: "bad proof" } }, 401)],
    ["a 409 without Retry-After", () => json({ error: { code: "conflict", message: "busy" } }, 409)],
    ["a framework 404", () => new Response("Not Found", { status: 404 })],
    ["a 404 not_found envelope", () => json({ error: { code: "not_found", message: "no user" } }, 404)],
  ])("%s at DELETE /me is a final AccountsError; the directory is untouched", async (_n, respond) => {
    const s = await setup({ accounts: async () => respond() });
    const e = await deleteAccount(...s.args()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).not.toBeInstanceOf(DeleteIncompleteError);
    expect(s.dir.submitted).toHaveLength(0);
    expect(s.tombstoned()).toBe(false);
  });

  it("a failed tombstone submit after the 204 is resumable from stepsDone ['accounts']", async () => {
    const s = await setup();
    const prev = s.dir.head(s.did).cid;
    const pending = await pendingAfterAccounts(s);
    expect(pending.did).toBe(s.did);
    expect(pending.subOrganizationId).toBe(SUB);
    expect(pending.prevCid).toBe(prev);
    expect(pending.signedTombstone.prev).toBe(prev);
    expect(JSON.parse(JSON.stringify(pending))).toEqual(pending);
  });
});

describe("resumeDelete", () => {
  it("from stepsDone ['accounts']: submits the tombstone only, with no session, stamper, accounts or Turnkey", async () => {
    const s = await setup();
    const pending = await pendingAfterAccounts(s);
    const done = await resumeDelete(s.cfg, pending, {});
    expect(s.order).toEqual(["submit"]);
    expect(s.accounts).not.toHaveBeenCalled();
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.wallet.sign).not.toHaveBeenCalled();
    expect(s.dir.submitted).toEqual([pending.signedTombstone]);
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
  });

  it("from stepsDone []: re-reads the head, stamps afresh, then DELETE /me and the tombstone", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    s.stampDeleteSubOrganization.mockClear();
    const before = Date.now();
    const done = await resumeDelete(s.cfg, pending, { turnkeyWithUserStamper: s.turnkey, session: s.session });
    expect(s.order).toEqual(["audit", "stamp", "accounts", "submit"]);
    expect(s.stampDeleteSubOrganization).toHaveBeenCalledTimes(1);
    const activity = s.activity(s.sentDeletions()[0]!);
    expect(Number(activity.timestampMs)).toBeGreaterThanOrEqual(before);
    expect(activity).toMatchObject({ organizationId: SUB, parameters: { deleteWithoutExport: false } });
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
  });

  it("a lost 204: the retry is a 204 too (accounts finds the sub-org gone) and the deletion finishes", async () => {
    const s = await setup();
    let first = true;
    s.accounts.mockImplementation(async () => {
      if (first) {
        first = false;
        throw new TypeError("connection reset after accounts answered");
      }
      return new Response(null, { status: 204 });
    });
    const err = (await deleteAccount(...s.args()).catch((e: unknown) => e)) as DeleteIncompleteError;
    expect(err.cause).toBeInstanceOf(NetworkError);
    const done = await resumeDelete(s.cfg, err.pending, { turnkeyWithUserStamper: s.turnkey, session: s.session });
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
    expect(s.tombstoned()).toBe(true);
  });

  it("refuses a session for another DID", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    await expect(
      resumeDelete(s.cfg, pending, {
        turnkeyWithUserStamper: s.turnkey,
        session: { ...s.session, did: "did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa" },
      })
    ).rejects.toMatchObject({ code: "session_required" });
    expect(s.accounts).not.toHaveBeenCalled();
  });

  it("refuses a session without approve", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    await expect(
      resumeDelete(s.cfg, pending, {
        turnkeyWithUserStamper: s.turnkey,
        session: { ...s.session, scopes: ["read"] },
      })
    ).rejects.toMatchObject({ code: "scope_missing" });
    expect(s.accounts).not.toHaveBeenCalled();
  });

  it("refuses to resend DELETE /me once the head moved: nothing stamped, nothing deleted", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    s.stampDeleteSubOrganization.mockClear();
    await moveHead(s);
    const err = await resumeDelete(s.cfg, pending, {
      turnkeyWithUserStamper: s.turnkey,
      session: s.session,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteHeadMovedError);
    expect((err as DeleteHeadMovedError).pending.stepsDone).toEqual([]);
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
  });

  it("refuses a tampered stored tombstone before stamping or calling accounts", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    s.stampDeleteSubOrganization.mockClear();
    const bad = { ...pending, signedTombstone: { ...pending.signedTombstone, sig: "AAAA" } };
    await expect(
      resumeDelete(s.cfg, bad, { turnkeyWithUserStamper: s.turnkey, session: s.session })
    ).rejects.toMatchObject({ code: "tombstone_signature_invalid" });
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
  });

  it("the head already being our tombstone still lets DELETE /me go, and counts the tombstone as done", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    s.dir.apply(s.did, pending.signedTombstone);
    const done = await resumeDelete(s.cfg, pending, { turnkeyWithUserStamper: s.turnkey, session: s.session });
    expect(s.accounts).toHaveBeenCalledTimes(1);
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
  });

  it("a tombstone applied by an earlier attempt whose response was lost counts as done", async () => {
    const s = await setup();
    const pending = await pendingAfterAccounts(s);
    s.dir.beforeSubmit = (did, op) => {
      s.dir.apply(did, op);
      return json({ error: "gateway timeout" }, 504);
    };
    const done = await resumeDelete(s.cfg, pending, {});
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
    expect(s.dir.head(s.did).cid).toBe(computeCid(pending.signedTombstone));
  });

  it("resubmitting an already-applied tombstone (Go answers 400 deactivated) counts as done", async () => {
    const s = await setup();
    const pending = await pendingAfterAccounts(s);
    s.dir.apply(s.did, pending.signedTombstone);
    const done = await resumeDelete(s.cfg, pending, {});
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
  });

  it("a rejection while the head is not this tombstone stays an error (resolve's 410 is not trusted)", async () => {
    const s = await setup();
    const pending = await pendingAfterAccounts(s);
    s.dir.beforeSubmit = () => json({ error: "bad" }, 400);
    const err = await resumeDelete(s.cfg, pending, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteIncompleteError);
    expect((err as DeleteIncompleteError).cause).toBeInstanceOf(DirectoryRejectedError);
    expect((err as DeleteIncompleteError).pending.stepsDone).toEqual(["accounts"]);
    expect(s.order).not.toContain("resolve");
  });

  it("a 409 at submit after DELETE /me surfaces DeleteHeadMovedError without re-signing", async () => {
    const s = await setup();
    const pending = await pendingAfterAccounts(s);
    await moveHead(s);
    const err = await resumeDelete(s.cfg, pending, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteHeadMovedError);
    expect((err as DeleteIncompleteError).cause).toBeInstanceOf(HeadMovedError);
    expect((err as DeleteIncompleteError).pending.stepsDone).toEqual(["accounts"]);
    expect(s.wallet.sign).not.toHaveBeenCalled();
  });
});

describe("deleteWithoutExport", () => {
  it.each([true, false])("stamps deleteWithoutExport=%s into the activity and keeps it in pending", async (flag) => {
    const s = await setup();
    const res = await deleteAccount(...s.args(flag));
    expect(s.activity(s.sentDeletions()[0]!).parameters.deleteWithoutExport).toBe(flag);
    expect(res.deleteWithoutExport).toBe(flag);
  });

  it("resumeDelete stamps the stored value", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    await resumeDelete(
      s.cfg,
      { ...pending, deleteWithoutExport: true },
      { turnkeyWithUserStamper: s.turnkey, session: s.session }
    );
    expect(s.activity(s.sentDeletions().at(-1)!).parameters.deleteWithoutExport).toBe(true);
  });

  it("with false and the wallets not exported, Turnkey's refusal (400) deletes nothing", async () => {
    const s = await setup({
      accounts: async () => json({ error: { code: "bad_request", message: "Could not delete the account" } }, 400),
    });
    const e = await deleteAccount(...s.args(false)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).toMatchObject({ code: "bad_request", status: 400 });
    expect(s.dir.submitted).toHaveLength(0);
  });
});

describe("DeleteIncompleteError", () => {
  it("code is a union of its literal codes, not string", () => {
    const pending = { stepsDone: [] } as unknown as PendingDeletion;
    const e = new DeleteIncompleteError(pending, "x");
    expectTypeOf(e.code).toEqualTypeOf<"delete_incomplete" | "delete_head_moved" | "tombstone_signature_invalid">();
    expect(e.code).toBe("delete_incomplete");
    expect(new DeleteHeadMovedError(pending, "x").code).toBe("delete_head_moved");
  });

  it("retryAfterSeconds comes from an AccountsError cause only", () => {
    const pending = { stepsDone: [] } as unknown as PendingDeletion;
    const conflict = new DeleteIncompleteError(pending, new AccountsError("conflict", 409, "m", 180));
    expect(conflict.retryAfterSeconds).toBe(180);
    const unavailable = new DeleteIncompleteError(pending, new AccountsError("unavailable", 503, "m"));
    expect(unavailable.retryAfterSeconds).toBe(undefined);
    const plain = new DeleteIncompleteError(pending, new Error("x"));
    expect(plain.retryAfterSeconds).toBe(undefined);
    expect(Object.keys(plain)).not.toContain("retryAfterSeconds");
  });
});

describe("deleteAccount checks the sub-org holds the wallet before signing (R6-F3)", () => {
  it("refuses a sub-org without the wallet: nothing signed, stamped or sent", async () => {
    const s = await setup();
    const [cfg, opts] = s.args();
    const e = await deleteAccount(cfg, { ...opts, subOrganizationId: OTHER_SUB }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TurnkeyError);
    expect(e).toMatchObject({ code: "sub_org_mismatch" });
    expect((e as Error).message).toContain(OTHER_SUB);
    expect(s.wallet.sign).not.toHaveBeenCalled();
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
    expect(s.dir.submitted).toHaveLength(0);
  });

  it("finds the wallet's account on the second page of the sub-org's accounts", async () => {
    const s = await setup();
    const own = {
      walletAccountId: "own",
      addressFormat: "ADDRESS_FORMAT_ETHEREUM",
      address: ethAddressFromDidKey(s.wallet.didKey),
      path: "m/44'/60'/0'/0/0",
    };
    const filler = Array.from({ length: 100 }, (_, i) => ({
      walletAccountId: `f${i}`,
      addressFormat: "ADDRESS_FORMAT_ETHEREUM",
      address: `0x${i.toString(16).padStart(40, "0")}`,
      path: `m/44'/60'/1'/0/${i}`,
    }));
    s.getWalletAccounts.mockImplementation((async (i: { paginationOptions?: { after?: string } }) => ({
      accounts: i.paginationOptions?.after ? [own] : filler,
    })) as never);
    const done = await deleteAccount(...s.args());
    expect(s.getWalletAccounts).toHaveBeenCalledTimes(2);
    expect(done.stepsDone).toEqual(["accounts", "tombstone"]);
  });

  it("resumeDelete does not read the sub-org (it may already be gone): accounts holds the deletion to the DID's own", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    s.getWalletAccounts.mockClear();
    await resumeDelete(s.cfg, pending, { turnkeyWithUserStamper: s.turnkey, session: s.session });
    expect(s.getWalletAccounts).not.toHaveBeenCalled();
  });
});

describe("a PendingDeletion is a bearer credential (R6-F4)", () => {
  it("DeleteIncompleteError keeps pending out of its enumerable fields and its JSON", async () => {
    const s = await setup();
    s.dir.beforeSubmit = () => json({ error: "bad gateway" }, 502);
    const err = (await deleteAccount(...s.args()).catch((e: unknown) => e)) as DeleteIncompleteError;
    expect(err).toBeInstanceOf(DeleteIncompleteError);
    const sig = err.pending.signedTombstone.sig;
    expect(err.pending.stepsDone).toEqual(["accounts"]);
    expect(Object.keys(err)).not.toContain("pending");
    expect(JSON.stringify(err)).not.toContain(sig);
    expect(JSON.stringify({ ...err })).not.toContain(sig);
    // What error reporters that copy extra error fields (Sentry's ExtraErrorData) collect.
    const extra = Object.fromEntries(Object.entries(err));
    expect(JSON.stringify(extra)).not.toContain(sig);
    expect(err.message).not.toContain(sig);
  });

  it("DeleteHeadMovedError too", () => {
    const pending = { stepsDone: [], signedTombstone: { sig: "SECRET" } } as unknown as PendingDeletion;
    const e = new DeleteHeadMovedError(pending, "x");
    expect(e.pending).toBe(pending);
    expect(Object.keys(e)).not.toContain("pending");
    expect(JSON.stringify(e)).not.toContain("SECRET");
  });
});

// Contract 3 (R8-F8): accounts refuses DELETE /me with 409 sole_org_admin while the caller is
// the only OrgAdmin of an org, with the org DIDs in `error.orgs` (the SDK also reads them beside
// it or in the message). Final, no Retry-After. Nothing is deleted: the signed tombstone is
// dropped, the sub-org and the DID untouched.
describe("DELETE /me 409 sole_org_admin is SoleOrgAdminError (contract 3)", () => {
  const ORG1 = "did:dimo:" + "a".repeat(24);
  const ORG2 = "did:dimo:" + "b2".repeat(12);
  const refuse = (body: unknown) => async () => json(body, 409);

  it.each([
    ["orgs in the error object", { error: { code: "sole_org_admin", message: "only admin", orgs: [ORG1, ORG2] } }],
    ["orgs beside the error object", { error: { code: "sole_org_admin", message: "only admin" }, orgs: [ORG1, ORG2] }],
    [
      "orgs only in the message",
      {
        error: {
          code: "sole_org_admin",
          message: `the account is the only admin of ${ORG1}, ${ORG2}; add another admin first`,
        },
      },
    ],
  ])("%s: typed error with the org DIDs, nothing destroyed", async (_n, body) => {
    const s = await setup({ accounts: refuse(body) });
    const e = await deleteAccount(...s.args()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SoleOrgAdminError);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).not.toBeInstanceOf(DeleteIncompleteError);
    expect(e).toMatchObject({ name: "SoleOrgAdminError", code: "sole_org_admin", status: 409 });
    expect((e as SoleOrgAdminError).orgs).toEqual([ORG1, ORG2]);
    expect((e as Error).message).toMatch(/^sole_org_admin: /);
    expect(s.dir.submitted).toHaveLength(0);
    expect(s.tombstoned()).toBe(false);
  });

  it("the body field wins over the message, and keeps only well-formed DIDs, once each", async () => {
    const body = {
      error: { code: "sole_org_admin", message: `only admin of ${ORG2}`, orgs: [ORG1, 7, "did:dimo:short", ORG1] },
    };
    const s = await setup({ accounts: refuse(body) });
    const e = (await deleteAccount(...s.args()).catch((x: unknown) => x)) as SoleOrgAdminError;
    expect(e.orgs).toEqual([ORG1]);
  });

  it("the message is read for exact DIDs only (no prefix of a longer string)", async () => {
    const body = { error: { code: "sole_org_admin", message: `orgs: ${ORG1}a, ${ORG2}.` } };
    const s = await setup({ accounts: refuse(body) });
    const e = (await deleteAccount(...s.args()).catch((x: unknown) => x)) as SoleOrgAdminError;
    expect(e.orgs).toEqual([ORG2]);
  });

  // Fix round 1: every shape accounts might send for `orgs`.
  it.each([
    [
      "{ did } objects in the error object",
      { error: { code: "sole_org_admin", message: "m", orgs: [{ did: ORG1, name: "Acme" }, { did: ORG2 }] } },
    ],
    [
      "{ did } objects beside the error object",
      { error: { code: "sole_org_admin", message: "m" }, orgs: [{ did: ORG1 }, { did: ORG2 }] },
    ],
    [
      "strings and { did } objects mixed",
      { error: { code: "sole_org_admin", message: "m", orgs: [ORG1, { did: ORG2 }] } },
    ],
    [
      "an empty error.orgs, DIDs beside it",
      { error: { code: "sole_org_admin", message: "m", orgs: [] }, orgs: [ORG1, ORG2] },
    ],
    [
      "an orgs field with no usable DID, DIDs in the message",
      {
        error: {
          code: "sole_org_admin",
          message: `only admin of ${ORG1} and ${ORG2}`,
          orgs: ["x", 7, { did: "did:dimo:short" }, { name: "Acme" }, null],
        },
      },
    ],
    [
      "an empty orgs field, DIDs in the message",
      { error: { code: "sole_org_admin", message: `only admin of ${ORG1}, ${ORG2}`, orgs: [] } },
    ],
    [
      "orgs not an array, DIDs in the message",
      { error: { code: "sole_org_admin", message: `only admin of ${ORG1}, ${ORG2}`, orgs: "x" } },
    ],
  ])("%s: orgs are both org DIDs", async (_n, body) => {
    const s = await setup({ accounts: refuse(body) });
    const e = (await deleteAccount(...s.args()).catch((x: unknown) => x)) as SoleOrgAdminError;
    expect(e).toBeInstanceOf(SoleOrgAdminError);
    expect(e.orgs).toEqual([ORG1, ORG2]);
  });

  it("no DIDs anywhere: still SoleOrgAdminError, with orgs []", async () => {
    const s = await setup({ accounts: refuse({ error: { code: "sole_org_admin", message: "only admin" } }) });
    const e = (await deleteAccount(...s.args()).catch((x: unknown) => x)) as SoleOrgAdminError;
    expect(e).toBeInstanceOf(SoleOrgAdminError);
    expect(e.orgs).toEqual([]);
  });

  it("another 409 without Retry-After stays a plain AccountsError", async () => {
    const s = await setup({ accounts: refuse({ error: { code: "conflict", message: "busy" }, orgs: [ORG1] }) });
    const e = await deleteAccount(...s.args()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AccountsError);
    expect(e).not.toBeInstanceOf(SoleOrgAdminError);
    expect(e).toMatchObject({ code: "conflict", status: 409 });
  });

  it("resumeDelete from stepsDone [] surfaces it too, leaving pending as it was", async () => {
    const s = await setup();
    const pending = await pendingBeforeAccounts(s);
    s.accounts.mockImplementation(refuse({ error: { code: "sole_org_admin", message: "x", orgs: [ORG1] } }));
    const e = await resumeDelete(s.cfg, pending, { turnkeyWithUserStamper: s.turnkey, session: s.session }).catch(
      (x: unknown) => x
    );
    expect(e).toBeInstanceOf(SoleOrgAdminError);
    expect((e as SoleOrgAdminError).orgs).toEqual([ORG1]);
    expect(pending.stepsDone).toEqual([]);
    expect(s.dir.submitted).toHaveLength(0);
  });
});

describe("deleteAccount refuses while a car is active (CarsActiveError), before anything is signed", () => {
  const salt = (b: number) => Buffer.from(new Uint8Array(32).fill(b)).toString("base64url");
  const sign = async (key: ReturnType<typeof k1Signer>, op: UnsignedOperation): Promise<Operation> => ({
    ...op,
    sig: await key.sign(encodeSigningPayload(op)),
  });

  /** A car of `person`'s, live, deleted (soft or hard) or sold, with its opening. */
  async function car(person: string, b: number, then: "live" | "soft" | "hard" | "sold") {
    const custody = k1Signer(b.toString(16).padStart(2, "0").repeat(32));
    const opening = { controller: person, era: 0, salt: salt(b) };
    const genesis = buildCarGenesis({ custodyKey: custody.didKey, commitment: controlCommitment(opening) });
    const ops = [await sign(custody, genesis)];
    const prev = computeCid(ops[0]!);
    if (then === "soft" || then === "hard") {
      ops.push(await sign(custody, buildCarTombstone(prev, new Date("2026-12-01T00:00:00Z"), then)));
    } else if (then === "sold") {
      const buyer = { controller: "did:dimo:bbbbbbbbbbbbbbbbbbbbbbbb", era: 1, salt: salt(b + 1) };
      const transfer: UnsignedOperation = {
        type: "dimo_transfer",
        rotationKeys: [k1Signer("99".repeat(32)).didKey],
        verificationMethods: {},
        alsoKnownAs: [],
        services: {},
        controlCommitment: controlCommitment(buyer),
        effectiveAt: "2026-11-01T00:00:00Z",
        prev,
      };
      ops.push(await sign(custody, transfer));
    }
    return { did: deriveDid(genesis), ops, opening };
  }

  /** setup(), with the person's repository open (dimo_org_host on the head) and `cars` holding these cars. */
  async function withCars(cars: { did: string; ops: Operation[] | null; opening: unknown }[]) {
    const s = await setup();
    await s.dir.append(s.did, s.owner, (head, cid) => buildPersonOrgHostUpdate(head, cid, HOST));
    const orgHost = fakeOrgHost([], { registered: true });
    for (const c of cars) {
      if (c.ops) s.dir.seed(c.did, c.ops);
      await orgHost.putRecord(s.did, VEHICLE_CONTROL, c.did, c.opening);
    }
    const ctx = {
      person: s.did,
      directory: new DirectoryClient(s.dir.base, s.fetchImpl as unknown as typeof fetch),
      orgHost: orgHost as unknown as OrgHostClient,
    };
    s.order.length = 0;
    const args = (over: Record<string, unknown> = { cars: ctx }) => [s.args()[0], { ...s.args()[1], ...over }] as const;
    return { ...s, orgHost, ctx, withCarsArgs: args };
  }

  it("an active car: CarsActiveError names it; nothing signed, stamped, sent or tombstoned", async () => {
    const vectorCar = vector("car-genesis-k1-custody").did;
    const s0 = await setup();
    // The vector car's opening names the vector wallet's DID, which is this person's.
    expect(s0.did).toBe(vector("genesis-wallet-only").did);
    const soft = await car(s0.did, 0x41, "soft");
    const s = await withCars([
      {
        did: vectorCar,
        ops: [signedVector("car-genesis-k1-custody")],
        opening: { controller: s0.did, era: 0, salt: VECTOR_CAR_SALT },
      },
      soft,
    ]);
    const err = await deleteAccount(...s.withCarsArgs()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarsActiveError);
    expect((err as CarsActiveError).code).toBe("cars_active");
    expect((err as CarsActiveError).cars).toEqual([vectorCar]);
    expect(s.wallet.sign).not.toHaveBeenCalled();
    expect(s.stampDeleteSubOrganization).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
    expect(s.tombstoned()).toBe(false);
  });

  it("only sold, deleted (soft and hard) and unfinished cars: the deletion goes ahead", async () => {
    const s0 = await setup();
    const sold = await car(s0.did, 0x51, "sold");
    const soft = await car(s0.did, 0x53, "soft");
    const hard = await car(s0.did, 0x55, "hard");
    const unfinished = await car(s0.did, 0x57, "live");
    const s = await withCars([sold, soft, hard, { ...unfinished, ops: null }]);
    const res = await deleteAccount(...s.withCarsArgs());
    expect(res.stepsDone).toEqual(["accounts", "tombstone"]);
    expect(s.orgHost.listRecords).toHaveBeenCalledWith(s.did, VEHICLE_CONTROL);
    expect(s.tombstoned()).toBe(true);
  });

  it("a live car under an opening that is not the person's does not block; the check runs before the wallet signs", async () => {
    const theirs = await car("did:dimo:cccccccccccccccccccccccc", 0x61, "live");
    const s = await withCars([theirs]);
    await deleteAccount(...s.withCarsArgs());
    // "resolve" is the router's label for a GET other than the audit log: here, the car's /control.
    expect(s.order.indexOf("resolve")).toBeGreaterThan(s.order.indexOf("wallets"));
    expect(s.order.indexOf("resolve")).toBeLessThan(s.order.indexOf("sign"));
  });

  it("a DID with a repository and no cars context (or one for another person): UsageError cars_required, nothing signed", async () => {
    const s = await withCars([]);
    for (const over of [{ cars: undefined }, { cars: { ...s.ctx, person: "did:dimo:cccccccccccccccccccccccc" } }]) {
      const err = await deleteAccount(...s.withCarsArgs(over)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UsageError);
      expect((err as UsageError).code).toBe("cars_required");
    }
    expect(s.wallet.sign).not.toHaveBeenCalled();
    expect(s.accounts).not.toHaveBeenCalled();
  });

  it("a DID that never opened a repository holds no car: no cars context needed, and none is read", async () => {
    const s = await setup();
    const orgHost = fakeOrgHost([]);
    const res = await deleteAccount(s.cfg, {
      ...s.args()[1],
      cars: { person: s.did, directory: new DirectoryClient(s.dir.base), orgHost: orgHost as unknown as OrgHostClient },
    });
    expect(res.stepsDone).toEqual(["accounts", "tombstone"]);
    expect(orgHost.listRecords).not.toHaveBeenCalled();
  });
});
