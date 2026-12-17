import { describe, expect, it, vi } from "vitest";

import { generateDpopKey } from "../../../src/accounts/auth/dpop.js";
import type { Scope, Session } from "../../../src/accounts/auth/signin.js";
import { NetworkError, UsageError } from "../../../src/accounts/errors.js";
import { OrgHostClient, OrgHostError } from "../../../src/accounts/orghost/index.js";

const URL_ = "https://host.dimo.org";
const ORG = "did:dimo:aaaaaaaaaaaaaaaaaaaaaaaa";
const VEH = "did:dimo:bbbbbbbbbbbbbbbbbbbbbbbb";
const KEY = "did:key:zDnaeTest";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const dec = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

async function setup(...answers: (Response | Error)[]) {
  const dpopKey = await generateDpopKey();
  let n = 0;
  const sessions = vi.fn(
    async (scope: Scope): Promise<Session> => ({
      did: ORG,
      token: `tok-${scope}-${++n}`,
      expiresAt: new Date(Date.now() + 60_000),
      dpopKey,
      scopes: [scope],
    })
  );
  const queue = [...answers];
  const fetchImpl = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => {
    const a = queue.shift();
    if (!a) throw new Error("no more answers");
    if (a instanceof Error) throw a;
    return a;
  });
  const client = new OrgHostClient({ url: `${URL_}/`, sessions, fetchImpl: fetchImpl as unknown as typeof fetch });
  const call = (i: number) => {
    const [url, init] = fetchImpl.mock.calls[i]!;
    const h = new Headers(init?.headers);
    return {
      url: String(url),
      method: init?.method,
      auth: h.get("authorization"),
      proof: h.get("dpop") ? dec(h.get("dpop")!.split(".")[1]!) : undefined,
      body: init?.body as string | undefined,
      contentType: h.get("content-type"),
    };
  };
  return { client, sessions, fetchImpl, call };
}

describe("OrgHostClient", () => {
  it("getOrg: GET /orgs/:org with read scope, DPoP auth and a proof without the query", async () => {
    const { client, sessions, call } = await setup(json(200, { did: ORG, key: KEY, head: { seq: 1 } }));
    expect(await client.getOrg(ORG)).toEqual({ key: KEY });
    expect(sessions).toHaveBeenCalledWith("read");
    const c = call(0);
    expect(c.url).toBe(`${URL_}/orgs/${ORG}`);
    expect(c.method).toBe("GET");
    expect(c.auth).toBe("DPoP tok-read-1");
    expect(c.proof).toMatchObject({ htm: "GET", htu: `${URL_}/orgs/${ORG}` });
    expect(c.proof.ath).toBeTruthy();
  });

  it("register: POST with approve scope and no body", async () => {
    const { client, sessions, call } = await setup(json(201, { did: ORG, key: KEY }));
    expect(await client.register(ORG)).toEqual({ key: KEY });
    expect(sessions).toHaveBeenCalledWith("approve");
    expect(call(0)).toMatchObject({ method: "POST", url: `${URL_}/orgs/${ORG}`, body: undefined });
  });

  it("register: 409 reads the key with getOrg", async () => {
    const { client, sessions, call } = await setup(
      json(409, { error: "org is already registered on this host" }),
      json(200, { did: ORG, key: KEY })
    );
    expect(await client.register(ORG)).toEqual({ key: KEY });
    expect(sessions.mock.calls.map((c) => c[0])).toEqual(["approve", "read"]);
    expect(call(1)).toMatchObject({ method: "GET", url: `${URL_}/orgs/${ORG}` });
  });

  it("putRecord: PUT with write scope and a JSON body", async () => {
    const { client, sessions, call } = await setup(
      json(201, { uri: "at://x", cid: "c", rev: "r", seq: 1, op: "create" })
    );
    expect(await client.putRecord(ORG, "network.dimo.car", "abc", { a: 1 })).toEqual({ uri: "at://x" });
    expect(sessions).toHaveBeenCalledWith("write");
    const c = call(0);
    expect(c).toMatchObject({ method: "PUT", url: `${URL_}/orgs/${ORG}/network.dimo.car/abc`, body: '{"a":1}' });
    expect(c.contentType).toBe("application/json");
  });

  it("createRecord: POST to the collection", async () => {
    const { client, call } = await setup(json(201, { uri: "at://y" }));
    expect(await client.createRecord(ORG, "network.dimo.car", { a: 1 })).toEqual({ uri: "at://y" });
    expect(call(0)).toMatchObject({ method: "POST", url: `${URL_}/orgs/${ORG}/network.dimo.car` });
  });

  it("a 202 is a WriteResult with pending and reasons", async () => {
    const { client } = await setup(json(202, { pending: "p1", uri: "at://z", reasons: ["needs a second look"] }));
    expect(await client.putRecord(ORG, "c", "r", {})).toEqual({
      uri: "at://z",
      pending: "p1",
      reasons: ["needs a second look"],
    });
  });

  it("listCommits reads the whole log, after=<last seq> until an empty page, with read scope", async () => {
    const commit = (seq: number, extra: Record<string, unknown> = {}) => ({
      did: ORG,
      seq,
      prev: "p",
      rev: "r",
      op: "put",
      collection: "network.dimo.org.vehicleControl",
      rkey: VEH,
      record: { controller: ORG, era: seq, salt: "s" },
      committedBy: "",
      committedAt: "2026-12-01T00:00:00Z",
      sig: "x",
      cid: `c${seq}`,
      ...extra,
    });
    const { client, call, sessions } = await setup(
      json(200, { commits: [commit(1), commit(2)] }),
      json(200, { commits: [commit(3, { op: "tombstone", record: undefined })] }),
      json(200, { commits: [] })
    );
    const out = await client.listCommits(ORG);
    expect(out.map((c) => c.seq)).toEqual([1, 2, 3]);
    expect(out[0]).toEqual({
      seq: 1,
      op: "put",
      collection: "network.dimo.org.vehicleControl",
      rkey: VEH,
      record: { controller: ORG, era: 1, salt: "s" },
      committedBy: "",
      committedAt: "2026-12-01T00:00:00Z",
      cid: "c1",
    });
    expect("record" in out[2]!).toBe(false);
    expect([0, 1, 2].map((i) => call(i).url)).toEqual([
      `${URL_}/orgs/${ORG}/commits?after=0`,
      `${URL_}/orgs/${ORG}/commits?after=2`,
      `${URL_}/orgs/${ORG}/commits?after=3`,
    ]);
    expect(sessions.mock.calls.every((c) => c[0] === "read")).toBe(true);
  });

  it("listCommits refuses a body without commits, a malformed commit, and paging that does not advance", async () => {
    await expect((await setup(json(200, {}))).client.listCommits(ORG)).rejects.toMatchObject({
      code: "invalid_response",
    });
    await expect((await setup(json(200, { commits: [{ seq: "1" }] }))).client.listCommits(ORG)).rejects.toMatchObject({
      code: "invalid_response",
    });
    const same = { seq: 0, op: "put", collection: "c", rkey: "k", cid: "c0" };
    await expect((await setup(json(200, { commits: [same] }))).client.listCommits(ORG)).rejects.toMatchObject({
      code: "invalid_response",
    });
    await expect((await setup(json(403, { error: "forbidden" }))).client.listCommits(ORG)).rejects.toBeInstanceOf(
      OrgHostError
    );
  });

  it("listRecords follows paging until an empty page, sending after=<last rkey>", async () => {
    const rec = (rkey: string) => ({
      uri: `at://${ORG}/c/${rkey}`,
      rkey,
      record: { n: rkey },
      committedBy: ORG,
      approvedBy: ["did:dimo:x"],
      seq: 1,
    });
    const { client, call } = await setup(
      json(200, { records: [rec("a"), rec("b")] }),
      json(200, { records: [rec("c")] }),
      json(200, { records: [] })
    );
    const out = await client.listRecords(ORG, "c");
    expect(out.map((r) => r.rkey)).toEqual(["a", "b", "c"]);
    expect(out[0]).toEqual({
      uri: `at://${ORG}/c/a`,
      rkey: "a",
      record: { n: "a" },
      committedBy: ORG,
      approvedBy: ["did:dimo:x"],
    });
    expect(call(0).url).toBe(`${URL_}/orgs/${ORG}/c`);
    expect(call(1).url).toBe(`${URL_}/orgs/${ORG}/c?after=b`);
    expect(call(2).url).toBe(`${URL_}/orgs/${ORG}/c?after=c`);
    // the proof's htu has no query
    expect(call(2).proof.htu).toBe(`${URL_}/orgs/${ORG}/c`);
  });

  it("getRecord: 200 record, 404 null, 410 tombstoned", async () => {
    const r = { uri: "u", rkey: "k", record: {}, committedBy: ORG };
    const { client } = await setup(json(200, r), json(404, { error: "not found" }), json(410, { ...r, tombstone: {} }));
    expect(await client.getRecord(ORG, "c", "k")).toEqual(r);
    expect(await client.getRecord(ORG, "c", "k")).toBeNull();
    await expect(client.getRecord(ORG, "c", "k")).rejects.toMatchObject({
      name: "OrgHostError",
      status: 410,
      code: "tombstoned",
    });
  });

  it("deleteRecord: DELETE with write scope; 404 is success", async () => {
    const { client, sessions, call } = await setup(json(200, { uri: "u" }), json(404, { error: "not found" }));
    await client.deleteRecord(ORG, "c", "k");
    expect(sessions).toHaveBeenCalledWith("write");
    expect(call(0)).toMatchObject({ method: "DELETE", url: `${URL_}/orgs/${ORG}/c/k` });
    await client.deleteRecord(ORG, "c", "k");
  });

  it("deleteRecord: a 409 for a record that reads back tombstoned is success", async () => {
    const { client, call } = await setup(
      json(409, { error: "record is already tombstoned" }),
      json(410, { error: "tombstoned" })
    );
    await client.deleteRecord(ORG, "c", "k");
    expect(call(1)).toMatchObject({ method: "GET", url: `${URL_}/orgs/${ORG}/c/k` });
  });

  it("deleteRecord: a 409 for a record that is not tombstoned throws the 409", async () => {
    const { client } = await setup(json(409, { error: "conflict" }), json(200, { uri: "u", value: {} }));
    await expect(client.deleteRecord(ORG, "c", "k")).rejects.toMatchObject({ status: 409 });
    const again = await setup(json(409, { error: "conflict" }), json(404, { error: "none" }));
    await expect(again.client.deleteRecord(ORG, "c", "k")).rejects.toMatchObject({ status: 409 });
  });

  it("vehicleAccess: GET the vehicle's access entries", async () => {
    const entry = { uri: "u", from: ORG, to: VEH, depth: 0, abilities: ["read"], refused: "expired" };
    const { client, call } = await setup(json(200, { vehicle: VEH, access: [entry] }));
    expect(await client.vehicleAccess(ORG, VEH)).toEqual([
      { uri: "u", from: ORG, to: VEH, abilities: ["read"], refused: "expired" },
    ]);
    expect(call(0).url).toBe(`${URL_}/orgs/${ORG}/vehicles/${VEH}/access`);
  });

  it("retries once, with a fresh session, on 401 token expired", async () => {
    const { client, sessions, call } = await setup(
      json(401, { error: "unauthenticated: token expired", code: "invalid_token" }),
      json(200, { did: ORG, key: KEY })
    );
    expect(await client.getOrg(ORG)).toEqual({ key: KEY });
    expect(sessions).toHaveBeenCalledTimes(2);
    expect(sessions.mock.calls[0]).toEqual(["read"]);
    expect(sessions.mock.calls[1]).toEqual(["read", { fresh: true }]);
    expect(call(0).auth).toBe("DPoP tok-read-1");
    expect(call(1).auth).toBe("DPoP tok-read-2");
  });

  it("does not retry twice", async () => {
    const expired = () => json(401, { error: "unauthenticated: token expired", code: "invalid_token" });
    const { client, fetchImpl } = await setup(expired(), expired(), json(200, {}));
    await expect(client.getOrg(ORG)).rejects.toMatchObject({ status: 401, code: "invalid_token" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 401 that is not an expired token", async () => {
    const { client, fetchImpl } = await setup(
      json(401, { error: "unauthenticated: invalid signature", code: "invalid_token" })
    );
    await expect(client.getOrg(ORG)).rejects.toBeInstanceOf(OrgHostError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("403 insufficient_scope carries the host's code", async () => {
    const { client } = await setup(
      json(403, { error: 'this needs a token with scope "write"', code: "insufficient_scope", scope: "write" })
    );
    await expect(client.deleteRecord(ORG, "c", "k")).rejects.toMatchObject({ status: 403, code: "insufficient_scope" });
  });

  it("a body without a code gets http_<status>; non-JSON bodies are tolerated", async () => {
    const { client } = await setup(json(400, { error: "bad record" }), new Response("boom", { status: 502 }));
    await expect(client.putRecord(ORG, "c", "r", {})).rejects.toMatchObject({ status: 400, code: "http_400" });
    await expect(client.getOrg(ORG)).rejects.toMatchObject({ status: 502 });
  });

  it("a rejected fetch is a NetworkError for the org host", async () => {
    const { client } = await setup(new TypeError("offline"));
    const e = await client.getOrg(ORG).catch((x) => x);
    expect(e).toBeInstanceOf(NetworkError);
    expect(e.service).toBe("org host");
  });

  it("refuses path segments that would change the route", async () => {
    const { client, fetchImpl } = await setup();
    await expect(client.getRecord(ORG, "c", "a/b")).rejects.toBeInstanceOf(UsageError);
    await expect(client.getRecord(ORG, "c", "..")).rejects.toBeInstanceOf(UsageError);
    await expect(client.listRecords(ORG, "c?x=1")).rejects.toBeInstanceOf(UsageError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
