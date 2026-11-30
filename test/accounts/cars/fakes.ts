import { vi } from "vitest";

import type { CarsContext } from "../../../src/accounts/cars/index.js";
import {
  computeCid,
  encodeSigningPayload,
  type Operation,
  verifyOpSignature,
} from "../../../src/accounts/core/index.js";
import type { DirectoryClient } from "../../../src/accounts/directory/client.js";
import { DidExistsError, DirectoryRejectedError, HeadMovedError } from "../../../src/accounts/errors.js";
import type { OrgHostClient, StoredRecord } from "../../../src/accounts/orghost/client.js";
import type { CarCustody } from "../../../src/accounts/signers/turnkey-custody.js";
import type { Signer } from "../../../src/accounts/signers/types.js";
import { k1Signer, signedVector, vector } from "../helpers.js";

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

/** An in-memory org host with a `registered key` and record store per collection. */
export function fakeOrgHost(events: Events, opts: { registered?: boolean } = {}) {
  const store = new Map<string, Map<string, StoredRecord>>();
  const state = { registered: opts.registered ?? false };
  let n = 0;
  const coll = (c: string) => {
    if (!store.has(c)) store.set(c, new Map());
    return store.get(c)!;
  };
  const fake = {
    store,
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
      return { uri };
    }),
    listRecords: vi.fn(async (_org: string, c: string) => [...coll(c).values()]),
    getRecord: vi.fn(async (_org: string, c: string, rkey: string) => coll(c).get(rkey) ?? null),
    deleteRecord: vi.fn(async (_org: string, c: string, rkey: string) => {
      events.push(`delete ${c}`);
      coll(c).delete(rkey);
    }),
    vehicleAccess: vi.fn(async () => [{ to: GRANTEE, from: PERSON, abilities: ["telemetry:read"], uri: "u" }]),
  };
  return fake;
}

/** In-memory custody: deterministic secp256k1 keys, oldest first. */
export function fakeCustody(): CarCustody & { made: Signer[] } {
  const made: Signer[] = [];
  return {
    made,
    createKey: async () => {
      const key = k1Signer((0x2000 + made.length + 1).toString(16).padStart(64, "0"));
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
