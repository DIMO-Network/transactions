import { vi } from "vitest";

import type { CarsContext } from "../../../src/accounts/cars/index.js";
import {
  computeCid,
  encodeSigningPayload,
  type Operation,
  verifyOpSignature,
} from "../../../src/accounts/core/index.js";
import type { DirectoryClient } from "../../../src/accounts/directory/client.js";
import { verifyAuditLog } from "../../../src/accounts/directory/verify.js";
import {
  DidExistsError,
  DidNotFoundError,
  DirectoryRejectedError,
  HeadMovedError,
} from "../../../src/accounts/errors.js";
import type { OrgHostClient, RepoCommit, StoredRecord } from "../../../src/accounts/orghost/client.js";
import type { CarCustody } from "../../../src/accounts/signers/turnkey-custody.js";
import { controlOf, k1Signer, signedVector, vector } from "../helpers.js";

export const PERSON = vector("genesis-wallet-only").did;
export const HOST = vector("person-update-add-org-host").unsigned.services.dimo_org_host!.endpoint;
export const DIMO_ORG = vector("person-update-add-dimo-org").unsigned.verificationMethods.dimo_org!;
export const GRANTEE = "did:dimo:cccccccccccccccccccccccc";
export const NOW = new Date("2026-11-30T12:00:00Z");

export type Events = string[];

/** The signature check of the real directory: a genesis by its first rotation key, an update by a rotation key of the head. */
function signedBy(op: Operation, keys: readonly string[]): boolean {
  const { sig, ...unsigned } = op;
  const payload = encodeSigningPayload(unsigned);
  return keys.some((k) => verifyOpSignature(payload, sig, k));
}

/**
 * An in-memory directory: logs per DID; submit enforces prev and checks the signature (a bad one is
 * DirectoryRejectedError, as the directory's 400). `failSubmit` makes the next submits throw.
 */
export function fakeDirectory(events: Events, seed: Record<string, Operation[]> = {}) {
  const logs = new Map<string, Operation[]>(Object.entries(seed).map(([k, v]) => [k, [...v]]));
  const state = { failSubmit: 0 };
  const fake = {
    logs,
    state,
    head: vi.fn(async (did: string) => {
      const log = logs.get(did);
      if (!log) throw new Error(`no ${did}`);
      const op = log.at(-1)!;
      return { cid: computeCid(op), op };
    }),
    resolve: vi.fn(async (did: string) => (logs.has(did) ? { id: did } : null)),
    /** The log as the real client returns it: through verifyAuditLog. */
    auditLog: vi.fn(async (did: string) => {
      const log = logs.get(did);
      if (!log) throw new DidNotFoundError(did);
      return verifyAuditLog(
        did,
        log.map((operation) => ({ did, cid: computeCid(operation), operation, createdAt: "2026-12-01T00:00:00Z" }))
      );
    }),
    control: vi.fn(async (did: string) => {
      const log = logs.get(did);
      return log ? controlOf(did, log) : null;
    }),
    submit: vi.fn(async (did: string, op: Operation) => {
      if (state.failSubmit > 0) {
        state.failSubmit--;
        throw new Error("directory down");
      }
      const log = logs.get(did);
      if (op.prev === null) {
        if (log) throw new DidExistsError("exists");
        if (!signedBy(op, op.rotationKeys.slice(0, 1))) throw new DirectoryRejectedError("genesis signature invalid");
      } else {
        const head = log?.at(-1);
        if (!head || computeCid(head) !== op.prev) throw new HeadMovedError("moved");
        if (!signedBy(op, head.rotationKeys)) throw new DirectoryRejectedError("update signature invalid");
        if (head.type === "plc_tombstone") throw new DirectoryRejectedError("DID has been deactivated");
        if (op.type === "plc_tombstone" && head.controlCommitment !== undefined && !op.effectiveAt)
          throw new DirectoryRejectedError("deactivating a controlled DID requires effectiveAt");
      }
      logs.set(did, [...(log ?? []), op]);
      events.push(`submit ${did === PERSON ? "person" : "car"}`);
      return { did, cid: computeCid(op) };
    }),
  };
  return fake;
}

export const freshPersonLog = (): Record<string, Operation[]> => ({
  [PERSON]: [signedVector("genesis-wallet-only")],
});

/** An in-memory org host with a `registered key`, a record store per collection, and its commit log. */
export function fakeOrgHost(events: Events, opts: { registered?: boolean } = {}) {
  const store = new Map<string, Map<string, StoredRecord>>();
  const commits: RepoCommit[] = [];
  const state = { registered: opts.registered ?? false };
  let n = 0;
  const coll = (c: string) => {
    if (!store.has(c)) store.set(c, new Map());
    return store.get(c)!;
  };
  const commit = (org: string, op: string, collection: string, rkey: string, record?: unknown) =>
    commits.push({
      seq: commits.length + 1,
      op,
      collection,
      rkey,
      ...(record === undefined ? {} : { record }),
      committedBy: org,
      committedAt: "2026-12-01T00:00:00Z",
      cid: `c${commits.length + 1}`,
    });
  const fake = {
    store,
    commits,
    state,
    register: vi.fn(async (org: string) => {
      events.push("register");
      state.registered = true;
      return { key: DIMO_ORG, org };
    }),
    getOrg: vi.fn(async () => ({ key: DIMO_ORG })),
    putRecord: vi.fn(async (org: string, c: string, rkey: string, body: unknown) => {
      events.push(`put ${c}`);
      coll(c).set(rkey, { uri: `at://${org}/${c}/${rkey}`, rkey, record: body, committedBy: org });
      commit(org, "put", c, rkey, body);
      return { uri: `at://${org}/${c}/${rkey}` };
    }),
    createRecord: vi.fn(async (org: string, c: string, body: unknown) => {
      const rkey = `3k${++n}`;
      events.push(`create ${c}`);
      const uri = `at://${org}/${c}/${rkey}`;
      // Like the real host: an empty uid is stamped with the record's address, a different one is refused.
      const given = (body as { uid?: string }).uid;
      if (given !== undefined && given !== uri) throw new Error("uid differs from the record address");
      coll(c).set(rkey, { uri, rkey, record: { ...(body as object), uid: uri }, committedBy: org });
      commit(org, "create", c, rkey, { ...(body as object), uid: uri });
      return { uri };
    }),
    listRecords: vi.fn(async (_org: string, c: string) => [...coll(c).values()]),
    getRecord: vi.fn(async (_org: string, c: string, rkey: string) => coll(c).get(rkey) ?? null),
    deleteRecord: vi.fn(async (org: string, c: string, rkey: string) => {
      events.push(`delete ${c}`);
      coll(c).delete(rkey);
      commit(org, "tombstone", c, rkey);
    }),
    listCommits: vi.fn(async () => commits.map((c) => ({ ...c }))),
    vehicleAccess: vi.fn(async () => [{ to: GRANTEE, from: PERSON, abilities: ["telemetry:read"], uri: "u" }]),
  };
  return fake;
}

/** In-memory custody: deterministic secp256k1 keys, oldest first (`base` keeps two accounts' keys apart). */
export function fakeCustody(base = 0x2000): CarCustody & { made: ReturnType<typeof k1Signer>[] } {
  const made: ReturnType<typeof k1Signer>[] = [];
  return {
    made,
    createKey: async () => {
      const key = k1Signer((base + made.length + 1).toString(16).padStart(64, "0"));
      made.push(key);
      return key;
    },
    keys: async () => [...made],
  };
}

export function makeCtx(
  over: {
    directory?: ReturnType<typeof fakeDirectory>;
    orgHost?: ReturnType<typeof fakeOrgHost>;
    custody?: CarCustody;
    events?: Events;
  } = {}
) {
  const events = over.events ?? [];
  const directory = over.directory ?? fakeDirectory(events, freshPersonLog());
  const orgHost = over.orgHost ?? fakeOrgHost(events);
  const custody = over.custody ?? fakeCustody();
  const ctx: CarsContext = {
    person: PERSON,
    wallet: k1Signer(),
    directory: directory as unknown as DirectoryClient,
    orgHost: orgHost as unknown as OrgHostClient,
    orgHostUrl: HOST,
    custody,
    now: () => NOW,
  };
  return { ctx, directory, orgHost, custody, events };
}

/** One person's account on `directory`: its own repository and its own custody keys (`keyBase` keeps them apart). */
export function account(
  person: string,
  directory: ReturnType<typeof fakeDirectory>,
  events: Events,
  keyBase: number,
  custody?: CarCustody
) {
  const keys = fakeCustody(keyBase);
  const made = makeCtx({
    directory,
    events,
    orgHost: fakeOrgHost(events, { registered: true }),
    custody: custody ?? keys,
  });
  made.ctx.person = person;
  return { ...made, keys };
}

/** The vectors' car DID (car-genesis-k1-custody), and the buyer of car-transfer (genesis-wallet-r1-signing). */
export const VECTOR_CAR = vector("car-genesis-k1-custody").did;
export const BUYER = vector("genesis-wallet-r1-signing").did;

/** Custody holding the given vector keys ("66": the genesis key, "77": the buyer's, "88": rotated after revoke_since). */
export function vectorCustody(...bytes: string[]) {
  const signers = bytes.map((b) => k1Signer(b.repeat(32)));
  const custody: CarCustody = {
    createKey: async () => {
      throw new Error("no new keys here");
    },
    keys: async () => [...signers],
  };
  return { custody, signers };
}

/**
 * A cars context over the vector car: its log is `ops` (did-ops.json case names), the person's
 * `vehicleControl` record was written with each of `openings` in turn (so the commit log holds
 * every version), and custody holds the keys `custody` names.
 */
export async function vectorCarCtx(opts: {
  ops: string[];
  /** Operations appended after `ops` (already signed). */
  extra?: Operation[];
  person?: string;
  openings?: { controller: string; era: number; salt: string }[];
  custody?: string[];
  now?: Date;
}) {
  const events: Events = [];
  const directory = fakeDirectory(events, { [VECTOR_CAR]: [...opts.ops.map(signedVector), ...(opts.extra ?? [])] });
  const orgHost = fakeOrgHost(events, { registered: true });
  const person = opts.person ?? PERSON;
  for (const o of opts.openings ?? [])
    await orgHost.putRecord(person, "network.dimo.org.vehicleControl", VECTOR_CAR, o);
  const { custody, signers } = vectorCustody(...(opts.custody ?? ["66"]));
  const made = makeCtx({ directory, orgHost, custody, events });
  made.ctx.person = person;
  made.ctx.now = () => opts.now ?? new Date("2026-12-08T12:00:00.734Z");
  events.length = 0;
  orgHost.putRecord.mockClear();
  return { ...made, signers };
}
