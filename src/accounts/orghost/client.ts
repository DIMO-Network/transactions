import { authedFetch } from "../auth/fetch.js";
import type { Scope, Session } from "../auth/signin.js";
import { normalizeUrl } from "../config.js";
import { AccountSdkError, UsageError } from "../errors.js";

/**
 * A session whose audience is the org host and whose `scopes` include `scope`. The client
 * calls it once per request, so it should cache and sign in again when the cached session
 * expires within 20 s. Tokens last 15 minutes, or 5 when they carry `approve`.
 *
 * After a 401 "token expired" the client calls it once more with `{ fresh: true }`. The callback
 * must then drop its cache and sign in again: returning the cached token would fail the same way.
 */
export type OrgHostSessions = (scope: Scope, opts?: { fresh?: boolean }) => Promise<Session>;

export type WriteResult = { uri: string; pending?: string; reasons?: string[] };

export type StoredRecord = {
  uri: string;
  rkey: string;
  record: unknown;
  committedBy: string;
  approvedBy?: string[];
};

export type AccessEntry = { to: string; from: string; abilities: string[]; uri: string; refused?: unknown };

/**
 * One commit of an org's repository log (did-directory's repo.Committed), oldest first: every
 * version of every record, so an older opening of `network.dimo.org.vehicleControl` is here after
 * the record moved on. `record` is absent on a tombstone (`op` "tombstone").
 */
export type RepoCommit = {
  seq: number;
  op: string;
  collection: string;
  rkey: string;
  record?: unknown;
  committedBy: string;
  committedAt: string;
  cid: string;
};

/**
 * The org host answered with an error. The host's body is `{error, code?}`: `message` is its
 * `error` text and `code` its `code` (`invalid_token`, `insufficient_scope`,
 * `too_many_requests`, `temporarily_unavailable`), or `http_<status>` when the host sent none. The SDK
 * adds `tombstoned` for a 410 and `invalid_response` for a 2xx body that was not the expected JSON.
 */
export class OrgHostError extends AccountSdkError {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  constructor(status: number, message: string, code?: string, retryAfterSeconds?: number) {
    super(code ?? `http_${status}`, `org host ${status}${code ? ` ${code}` : ""}: ${message}`);
    this.name = "OrgHostError";
    this.status = status;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

// atproto record keys, DIDs and collection NSIDs: nothing here needs percent-encoding, and
// a segment outside it could change the route or the DPoP htu the host checks.
const SEGMENT = /^[A-Za-z0-9._:~-]{1,512}$/;

function seg(what: string, value: string): string {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new UsageError("path_segment_invalid", `${what} ${JSON.stringify(value)} is not a valid path segment`);
  }
  return value;
}

/**
 * A client for an org host's repository routes (did-directory's internal/orghost). Every
 * request carries `Authorization: DPoP <token>` and a fresh DPoP proof (htm, htu without the
 * query, ath) from the session's key; `sessions(scope)` supplies the session per request.
 *
 * A 401 whose body says the token expired gets one `sessions(scope, { fresh: true })` and one retry.
 */
export class OrgHostClient {
  private readonly base: string;
  private readonly sessions: OrgHostSessions;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(opts: { url: string; sessions: OrgHostSessions; fetchImpl?: typeof fetch }) {
    this.base = normalizeUrl(opts.url);
    this.sessions = opts.sessions;
    this.fetchImpl = opts.fetchImpl;
  }

  /** POST /orgs/:org (approve). A 409 means it is registered already: the key is read with getOrg. */
  async register(org: string): Promise<{ key: string }> {
    const res = await this.request("approve", "POST", `/orgs/${seg("org", org)}`);
    if (res.status === 409) {
      await res.body?.cancel().catch(() => undefined);
      return this.getOrg(org);
    }
    return { key: keyOf(await this.ok(res)) };
  }

  /** GET /orgs/:org (read): the org's #dimo_org key. */
  async getOrg(org: string): Promise<{ key: string }> {
    const res = await this.request("read", "GET", `/orgs/${seg("org", org)}`);
    return { key: keyOf(await this.ok(res)) };
  }

  /** PUT /orgs/:org/:collection/:rkey (write). A write parked for approval (202) has `pending`. */
  async putRecord(org: string, collection: string, rkey: string, body: unknown): Promise<WriteResult> {
    const path = `/orgs/${seg("org", org)}/${seg("collection", collection)}/${seg("rkey", rkey)}`;
    return writeResult(await this.ok(await this.request("write", "PUT", path, body)));
  }

  /** POST /orgs/:org/:collection (write): the host picks the record key. */
  async createRecord(org: string, collection: string, body: unknown): Promise<WriteResult> {
    const path = `/orgs/${seg("org", org)}/${seg("collection", collection)}`;
    return writeResult(await this.ok(await this.request("write", "POST", path, body)));
  }

  /**
   * GET /orgs/:org/:collection (read), following the host's paging with `after=<last rkey>`
   * until a page comes back empty. The host fills a page with what the caller may read, and
   * clamps `limit` to its own page size, so a page shorter than the client's limit does not
   * prove the end; no limit is sent, and the one extra request for the empty page is the price.
   */
  async listRecords(org: string, collection: string): Promise<StoredRecord[]> {
    const path = `/orgs/${seg("org", org)}/${seg("collection", collection)}`;
    const out: StoredRecord[] = [];
    let after: string | undefined;
    for (;;) {
      const q = after === undefined ? "" : `?after=${encodeURIComponent(after)}`;
      const body = (await this.ok(await this.request("read", "GET", path + q))) as { records?: unknown } | null;
      if (!Array.isArray(body?.records)) throw invalid("list answered without records");
      const page = (body.records as unknown[]).map(stored);
      if (page.length === 0) return out;
      out.push(...page);
      const next = page[page.length - 1]!.rkey;
      if (next === after) throw invalid("list paging did not advance");
      after = next;
    }
  }

  /** GET /orgs/:org/:collection/:rkey (read): null when there is none; a tombstoned one is OrgHostError `tombstoned`. */
  async getRecord(org: string, collection: string, rkey: string): Promise<StoredRecord | null> {
    const path = `/orgs/${seg("org", org)}/${seg("collection", collection)}/${seg("rkey", rkey)}`;
    const res = await this.request("read", "GET", path);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (res.status === 410) {
      await res.body?.cancel().catch(() => undefined);
      throw new OrgHostError(410, "record is tombstoned", "tombstoned");
    }
    return stored(await this.ok(res));
  }

  /** DELETE /orgs/:org/:collection/:rkey (write). A 404 means it is gone already, and so does a 409 whose record reads back tombstoned: both are success. */
  async deleteRecord(org: string, collection: string, rkey: string): Promise<void> {
    const path = `/orgs/${seg("org", org)}/${seg("collection", collection)}/${seg("rkey", rkey)}`;
    const res = await this.request("write", "DELETE", path);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return;
    }
    if (res.status === 409) {
      // The host answers 409 for a record already tombstoned: a second revoke is success.
      const conflict = await this.ok(res).then(
        () => undefined,
        (e: unknown) => e
      );
      const tombstoned = await this.getRecord(org, collection, rkey).then(
        () => false,
        (e: unknown) => e instanceof OrgHostError && e.code === "tombstoned"
      );
      if (tombstoned) return;
      throw conflict;
    }
    await this.ok(res);
  }

  /**
   * GET /orgs/:org/commits (read; the host requires `org:admin`, which the org itself has): the
   * whole log, following `after=<last seq>` until a page comes back empty, as listRecords does.
   */
  async listCommits(org: string): Promise<RepoCommit[]> {
    const path = `/orgs/${seg("org", org)}/commits`;
    const out: RepoCommit[] = [];
    let after = 0;
    for (;;) {
      const body = (await this.ok(await this.request("read", "GET", `${path}?after=${after}`))) as {
        commits?: unknown;
      } | null;
      if (!Array.isArray(body?.commits)) throw invalid("commits answered without commits");
      const page = (body.commits as unknown[]).map(commit);
      if (page.length === 0) return out;
      out.push(...page);
      const next = page[page.length - 1]!.seq;
      if (next <= after) throw invalid("commits paging did not advance");
      after = next;
    }
  }

  /** GET /orgs/:org/vehicles/:vehicle/access (read): who may do what to the vehicle now. */
  async vehicleAccess(org: string, vehicle: string): Promise<AccessEntry[]> {
    const path = `/orgs/${seg("org", org)}/vehicles/${seg("vehicle", vehicle)}/access`;
    const body = (await this.ok(await this.request("read", "GET", path))) as { access?: unknown } | null;
    if (!Array.isArray(body?.access)) throw invalid("access answered without an access list");
    return (body.access as Record<string, unknown>[]).map((e) => ({
      to: String(e.to),
      from: String(e.from),
      abilities: Array.isArray(e.abilities) ? (e.abilities as string[]) : [],
      uri: String(e.uri),
      ...(e.refused !== undefined && e.refused !== "" ? { refused: e.refused } : {}),
    }));
  }

  private async request(scope: Scope, method: string, path: string, body?: unknown): Promise<Response> {
    const url = this.base + path;
    for (let attempt = 0; ; attempt++) {
      const session = await (attempt === 0 ? this.sessions(scope) : this.sessions(scope, { fresh: true }));
      const f = authedFetch({ fetchImpl: this.fetchImpl }, session, "org host");
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers = { "Content-Type": "application/json" };
      }
      const res = await f(url, init);
      if (res.status === 401 && attempt === 0 && (await expired(res))) continue;
      return res;
    }
  }

  /** The parsed JSON of a 2xx answer; anything else is an OrgHostError. */
  private async ok(res: Response): Promise<unknown> {
    if (res.status < 200 || res.status >= 300) throw await errorFrom(res);
    try {
      return JSON.parse(await res.text());
    } catch {
      throw invalid(`answered HTTP ${res.status} with a body that is not JSON`);
    }
  }
}

const invalid = (message: string) => new OrgHostError(502, message, "invalid_response");

async function readError(res: Response): Promise<{ message: string; code?: string }> {
  let message = `org host returned HTTP ${res.status}`;
  let code: string | undefined;
  try {
    const e = JSON.parse(await res.clone().text()) as { error?: unknown; code?: unknown } | null;
    if (typeof e?.error === "string") message = e.error;
    if (typeof e?.code === "string") code = e.code;
  } catch {
    /* non-JSON body */
  }
  return { message, code };
}

/** True for the host's 401 "token expired" (auth.go: `unauthenticated: token expired`). */
async function expired(res: Response): Promise<boolean> {
  const { message } = await readError(res);
  return /token expired/i.test(message);
}

async function errorFrom(res: Response): Promise<OrgHostError> {
  const { message, code } = await readError(res);
  const ra = res.headers.get("retry-after")?.trim();
  return new OrgHostError(res.status, message, code, ra && /^\d+$/.test(ra) ? Number(ra) : undefined);
}

function keyOf(body: unknown): string {
  const key = (body as { key?: unknown } | null)?.key;
  if (typeof key !== "string" || key === "") throw invalid("answer has no key");
  return key;
}

function writeResult(body: unknown): WriteResult {
  const b = body as { uri?: unknown; pending?: unknown; reasons?: unknown } | null;
  if (typeof b?.uri !== "string") throw invalid("write answered without a uri");
  return {
    uri: b.uri,
    ...(typeof b.pending === "string" ? { pending: b.pending } : {}),
    ...(Array.isArray(b.reasons) ? { reasons: b.reasons as string[] } : {}),
  };
}

function commit(body: unknown): RepoCommit {
  const b = body as Record<string, unknown> | null;
  if (
    !Number.isSafeInteger(b?.seq) ||
    typeof b?.op !== "string" ||
    typeof b.collection !== "string" ||
    typeof b.rkey !== "string" ||
    typeof b.cid !== "string"
  ) {
    throw invalid("commit answered without seq, op, collection, rkey and cid");
  }
  return {
    seq: b.seq as number,
    op: b.op,
    collection: b.collection,
    rkey: b.rkey,
    ...(b.record === undefined ? {} : { record: b.record }),
    committedBy: String(b.committedBy ?? ""),
    committedAt: String(b.committedAt ?? ""),
    cid: b.cid,
  };
}

function stored(body: unknown): StoredRecord {
  const b = body as Record<string, unknown> | null;
  if (typeof b?.uri !== "string" || typeof b.rkey !== "string") throw invalid("record answered without uri and rkey");
  return {
    uri: b.uri,
    rkey: b.rkey,
    record: b.record,
    committedBy: String(b.committedBy ?? ""),
    ...(Array.isArray(b.approvedBy) ? { approvedBy: b.approvedBy as string[] } : {}),
  };
}
