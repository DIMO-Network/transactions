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
  DeactivatedError,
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

/** did-directory's MaxClockSkew: how far a signed effectiveAt may be from the directory's clock. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/** The start of the log's current control era (the last transfer's or revoke_since's effectiveAt), or null for the genesis era. */
function eraStart(log: readonly Operation[]): string | null {
  let start: string | null = null;
  for (const op of log) {
    if ((op.type === "dimo_transfer" || op.type === "dimo_revoke_since") && op.effectiveAt !== undefined) {
      start = op.effectiveAt;
    }
  }
  return start;
}

/**
 * did-directory's time rules (internal/did/operation.go ValidateTransition) for an operation on a
 * controlled DID whose head is `log`'s last: a transfer, move or revoke_since, and a tombstone,
 * need an effectiveAt within 5 minutes of the directory's clock `now`; a transfer's or move's
 * must be strictly after the current era's start, a tombstone's not before it. The refusal's
 * text, as the directory words it, or undefined.
 */
function transitionRefusal(log: readonly Operation[], op: Operation, now: Date): string | undefined {
  const controlled = log.at(-1)!.controlCommitment !== undefined;
  const custodyChange = op.type === "dimo_transfer" || op.type === "dimo_move";
  if (!custodyChange && op.type !== "dimo_revoke_since" && !(op.type === "plc_tombstone" && controlled)) {
    return undefined;
  }
  if (op.effectiveAt === undefined || !Number.isFinite(Date.parse(op.effectiveAt))) {
    return op.type === "plc_tombstone"
      ? "deactivating a controlled DID requires effectiveAt"
      : `${op.type} requires effectiveAt`;
  }
  const at = Date.parse(op.effectiveAt);
  if (Math.abs(at - now.getTime()) > MAX_CLOCK_SKEW_MS) return "effectiveAt must be within 5m0s of the directory clock";
  const start = eraStart(log);
  if (start === null) return undefined;
  if (custodyChange && !(at > Date.parse(start))) return `effectiveAt must be after the current era start ${start}`;
  if (op.type === "plc_tombstone" && at < Date.parse(start)) {
    return `effectiveAt must be within the current era (starts ${start})`;
  }
  return undefined;
}

/** The two markers, each refused outside its one operation (did-directory's ValidateUpdate). */
function markerRefusal(op: Operation): string | undefined {
  if (op.type !== "dimo_transfer" && Object.hasOwn(op.services, "dimo_prior_era")) {
    return "dimo_prior_era is only for dimo_transfer";
  }
  if (op.type !== "plc_tombstone" && Object.hasOwn(op.services, "dimo_delete")) {
    return "dimo_delete is only for a tombstone";
  }
  return undefined;
}

/** did-directory's sameStateExceptCustody, for a move: its services are the head's, a sale's marker aside. */
function moveStateRefusal(head: Operation, op: Operation): string | undefined {
  if (op.type !== "dimo_move") return undefined;
  const plain = (o: Operation) =>
    JSON.stringify(
      Object.entries(o.services)
        .filter(([id]) => id !== "dimo_prior_era")
        .map(([id, s]) => [id, s.type, s.endpoint])
        .sort()
    );
  return plain(head) === plain(op) ? undefined : "dimo_move may only rotate rotationKeys and re-commit control";
}

/**
 * did-directory's ValidateMoveCommitment, run after the transition rules: a dimo_move's
 * commitment must be one no operation of the log carried. The refusal's text, or undefined.
 */
function moveCommitmentRefusal(log: readonly Operation[], op: Operation): string | undefined {
  if (op.type !== "dimo_move" || op.controlCommitment === undefined) return undefined;
  return log.some((o) => o.controlCommitment === op.controlCommitment)
    ? "dimo_move must set a controlCommitment the DID has never held: this one was already held, and an opening of it would verify again"
    : undefined;
}

/**
 * An in-memory directory: logs per DID. submit checks an update in did-directory's order
 * (internal/handlers/validate.go checkUpdate): a deactivated head (400), prev (409, HeadMovedError),
 * the signature (400), then the transition's time rules (400, transitionRefusal) on its clock
 * `state.now` (after the markers' and a move's state rules), then a move's commitment against the whole log (400, moveCommitmentRefusal); each
 * refusal worded as the directory words it. `failSubmit` makes the next submits
 * throw. `people` are person DIDs it resolves without a log of theirs; resolve throws
 * DeactivatedError for a DID whose log ends in a tombstone, as the real client does on a 410.
 */
export function fakeDirectory(events: Events, seed: Record<string, Operation[]> = {}) {
  const logs = new Map<string, Operation[]>(Object.entries(seed).map(([k, v]) => [k, [...v]]));
  const state = { failSubmit: 0, now: (): Date => NOW };
  const people = new Set<string>();
  const fake = {
    logs,
    state,
    people,
    head: vi.fn(async (did: string) => {
      const log = logs.get(did);
      if (!log) throw new Error(`no ${did}`);
      const op = log.at(-1)!;
      return { cid: computeCid(op), op };
    }),
    resolve: vi.fn(async (did: string) => {
      const log = logs.get(did);
      if (log?.at(-1)!.type === "plc_tombstone") throw new DeactivatedError(did);
      return log || people.has(did) ? { id: did } : null;
    }),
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
        if (!signedBy(op, op.rotationKeys.slice(0, 1))) {
          throw new DirectoryRejectedError("invalid signature: genesis signature invalid");
        }
      } else {
        if (!log) throw new DirectoryRejectedError("invalid create operation: a genesis has no prev");
        const head = log.at(-1)!;
        if (head.type === "plc_tombstone") {
          throw new DirectoryRejectedError("invalid transition: DID has been deactivated");
        }
        if (computeCid(head) !== op.prev) throw new HeadMovedError("prev CID does not match current head");
        if (!signedBy(op, head.rotationKeys)) {
          throw new DirectoryRejectedError("invalid signature: update signature invalid");
        }
        const refused =
          markerRefusal(op) ??
          moveStateRefusal(head, op) ??
          transitionRefusal(log, op, state.now()) ??
          moveCommitmentRefusal(log, op);
        if (refused !== undefined) throw new DirectoryRejectedError(`invalid transition: ${refused}`);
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
      const uri = `at://${org}/${c}/${rkey}`;
      // Like the real host: a policy is stamped with its address.
      const record = c === "network.dimo.delegation" ? { ...(body as object), uid: uri } : body;
      coll(c).set(rkey, { uri, rkey, record, committedBy: org });
      commit(org, "put", c, rkey, record);
      return { uri };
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
  // The SDK's waits return at once; each one's length is recorded.
  const sleep = vi.fn(async (_ms: number) => {});
  const ctx: CarsContext = {
    person: PERSON,
    wallet: k1Signer(),
    directory: directory as unknown as DirectoryClient,
    orgHost: orgHost as unknown as OrgHostClient,
    orgHostUrl: HOST,
    custody,
    now: () => NOW,
    sleep,
  };
  return { ctx, directory, orgHost, custody, events, sleep };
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
  // The person's DID resolves (sellCar checks the buyer's does).
  directory.people.add(person);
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
  directory.state.now = made.ctx.now;
  events.length = 0;
  orgHost.putRecord.mockClear();
  return { ...made, signers };
}
