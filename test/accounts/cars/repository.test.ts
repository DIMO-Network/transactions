import { describe, expect, it, vi } from "vitest";

import { openRepository } from "../../../src/accounts/cars/index.js";
import { PolicyError } from "../../../src/accounts/core/index.js";
import { k1Signer, signedVector } from "../helpers.js";
import { DIMO_ORG, fakeDirectory, fakeOrgHost, HOST, makeCtx, PERSON } from "./fakes.js";

describe("openRepository", () => {
  it("from a fresh DID: host update, register, key update, in order", async () => {
    const { ctx, events, directory } = makeCtx();
    expect(await openRepository(ctx)).toEqual({ dimoOrgKey: DIMO_ORG });
    expect(events).toEqual(["submit person", "register", "submit person"]);
    const head = directory.logs.get(PERSON)!.at(-1)!;
    expect(head.services.dimo_org_host?.endpoint).toBe(HOST);
    expect(head.verificationMethods.dimo_org).toBe(DIMO_ORG);
  });

  it("run again makes no call", async () => {
    const { ctx, events } = makeCtx();
    await openRepository(ctx);
    events.length = 0;
    expect(await openRepository(ctx)).toEqual({ dimoOrgKey: DIMO_ORG });
    expect(events).toEqual([]);
  });

  it("finishes from a run stopped after the host update", async () => {
    const events: string[] = [];
    const directory = fakeDirectory(events, {
      [PERSON]: [signedVector("genesis-wallet-only"), signedVector("person-update-add-org-host")],
    });
    const { ctx } = makeCtx({ directory, events });
    await openRepository(ctx);
    expect(events).toEqual(["register", "submit person"]);
  });

  it("finishes from a run stopped after register (host registered, key unpublished)", async () => {
    const events: string[] = [];
    const directory = fakeDirectory(events, {
      [PERSON]: [signedVector("genesis-wallet-only"), signedVector("person-update-add-org-host")],
    });
    const orgHost = fakeOrgHost(events, { registered: true });
    const { ctx } = makeCtx({ directory, orgHost, events });
    await openRepository(ctx);
    expect(orgHost.register).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e === "submit person")).toHaveLength(1);
  });

  it("refuses a head naming another host, writing nothing", async () => {
    const fresh = makeCtx();
    await openRepository(fresh.ctx);
    fresh.events.length = 0;
    fresh.orgHost.register.mockClear();
    fresh.ctx.orgHostUrl = "https://other.dimo.org";
    await expect(openRepository(fresh.ctx)).rejects.toMatchObject({ code: "service_conflict" });
    await expect(openRepository(fresh.ctx)).rejects.toBeInstanceOf(PolicyError);
    expect(fresh.orgHost.register).not.toHaveBeenCalled();
    expect(fresh.events).toEqual([]);
  });

  // Browsers have no Buffer. Only Buffer.compare is hidden: cborg picks Buffer or
  // TextEncoder when it loads, so removing Buffer now would break it, not this code.
  it("never calls Buffer.compare (browsers have no Buffer)", async () => {
    const { ctx, events } = makeCtx();
    vi.stubGlobal(
      "Buffer",
      new Proxy(Buffer, { get: (t, p, r) => (p === "compare" ? undefined : Reflect.get(t, p, r)) })
    );
    try {
      expect(await openRepository(ctx)).toEqual({ dimoOrgKey: DIMO_ORG });
      events.length = 0;
      expect(await openRepository(ctx)).toEqual({ dimoOrgKey: DIMO_ORG });
      expect(events).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a wallet that is not a rotation key", async () => {
    const { ctx, events } = makeCtx();
    ctx.wallet = k1Signer("33".repeat(32));
    await expect(openRepository(ctx)).rejects.toMatchObject({ code: "rotation_locked" });
    expect(events).toEqual([]);
  });
});
