import type { TurnkeyClient } from "@turnkey/http";

import { authedFetch } from "../auth/fetch.js";
import { requireScopes } from "../auth/scopes.js";
import { serverNow, type Session } from "../auth/signin.js";
import { blockingCars, type CarsGateContext } from "../cars/gate.js";
import { normalizeUrl, type SdkConfig } from "../config.js";
import { DID_RE, DID_SOURCE } from "../core/encoding.js";
import {
  buildTombstone,
  computeCid,
  encodeSigningPayload,
  ethAddressFromDidKey,
  type Operation,
  verifyOpSignature,
} from "../core/index.js";
import { ORG_HOST_SERVICE } from "../core/org-policy.js";
import { type AuditEntry, type DirectoryClient, directoryFor } from "../directory/client.js";
import {
  AccountSdkError,
  AccountsError,
  CarsActiveError,
  DeactivatedError,
  HeadMovedError,
  NetworkError,
  PolicyError,
  SoleOrgAdminError,
  TurnkeyError,
  UsageError,
} from "../errors.js";
import type { Signer } from "../signers/types.js";
import { listWalletAccounts, type WalletAccount } from "../signers/wallet-accounts.js";
import { isObject } from "./response.js";
import type { StampedRequest } from "./session-account.js";

/**
 * The steps a deletion has finished:
 * - `accounts`: DELETE /api/v2/me answered 204. Accounts forwarded the user's stamped
 *   DELETE_SUB_ORGANIZATION, Turnkey completed it (or the sub-org was already gone), and
 *   accounts deleted its rows; or accounts had no account for the DID.
 * - `tombstone`: the directory holds the signed tombstone; the DID is deactivated.
 */
export type DeleteStep = "accounts" | "tombstone";

/**
 * Everything needed to finish a deletion without signing the tombstone again. It is plain
 * JSON, but it is a bearer credential: `signedTombstone` deactivates the DID for good, for
 * whoever submits it, for as long as the head stays at `prevCid`, even if the user changes
 * their mind. Persist it only on the device (IndexedDB, the platform keystore), never log
 * it, and never send it to a server or an error reporter. DeleteIncompleteError keeps it in
 * a non-enumerable `pending`, so reporters that copy an error's own fields skip it.
 * It holds no Turnkey stamp: resumeDelete stamps a fresh deletion whenever it sends
 * DELETE /me again (accounts refuses a stamp more than an hour old).
 */
export interface PendingDeletion {
  did: string;
  /** The Turnkey sub-org that holds the DID's wallet: the one DELETE /me deletes. */
  subOrganizationId: string;
  signedTombstone: Operation;
  /** The head cid the tombstone was signed against. */
  prevCid: string;
  stepsDone: DeleteStep[];
  /** Stamped into every DELETE_SUB_ORGANIZATION, deleteAccount's and each resumeDelete's. */
  deleteWithoutExport: boolean;
}

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export type DeleteIncompleteCode = "delete_incomplete" | "delete_head_moved" | "tombstone_signature_invalid";

/**
 * A deletion stopped part-way: finish it with resumeDelete(pending). `pending` can be
 * persisted (on the device only: it is a bearer credential, see PendingDeletion); `cause` is
 * the underlying failure. With stepsDone [] (DELETE /me not done: a network error, a 5xx
 * such as 503 `unavailable`, a 429, a 409 `conflict` "org creation in progress", or the
 * stamper failing), resumeDelete needs a session and the Turnkey stamper again, and stamps a
 * fresh deletion. `retryAfterSeconds` is accounts' Retry-After when it sent one (180 for an
 * org creation in progress): wait that long before resuming. `pending` is non-enumerable,
 * so JSON.stringify and error reporters that copy an error's own enumerable fields leave the
 * signed tombstone out.
 */
export class DeleteIncompleteError extends AccountSdkError {
  declare readonly code: DeleteIncompleteCode;
  declare readonly pending: PendingDeletion;
  declare readonly retryAfterSeconds?: number;
  constructor(pending: PendingDeletion, cause: unknown, code: DeleteIncompleteCode = "delete_incomplete") {
    super(code, `account deletion incomplete (done: ${pending.stepsDone.join(", ") || "none"}): ${describe(cause)}`, {
      cause,
    });
    this.name = "DeleteIncompleteError";
    Object.defineProperty(this, "pending", { value: pending, enumerable: false, writable: false, configurable: false });
    const retryAfter = cause instanceof AccountsError ? cause.retryAfterSeconds : undefined;
    if (retryAfter !== undefined) this.retryAfterSeconds = retryAfter;
  }
}

/**
 * The DID's head is no longer the one the tombstone was signed against: something else
 * wrote to the DID. The SDK never re-signs. With stepsDone [] it was seen before DELETE /me,
 * so nothing was deleted and the wallet still exists: call deleteAccount again, which signs a
 * tombstone against the new head. With stepsDone ["accounts"] the directory refused the
 * tombstone after the sub-org was deleted: the wallet is gone and cannot sign again, so the
 * DID stays active unless another of its rotation keys deactivates it.
 */
export class DeleteHeadMovedError extends DeleteIncompleteError {
  constructor(pending: PendingDeletion, cause: unknown) {
    super(pending, cause, "delete_head_moved");
    this.name = "DeleteHeadMovedError";
  }
}

export interface DeleteAccountOptions {
  /**
   * Identity token carrying scope `approve`. dauth grants `approve` only to a key that is
   * also a rotation key of the DID, so for a person this session must come from signIn
   * with the wallet (`fragment: "wallet"`); asking for `approve` with a device key fails
   * with KeyNotAllowedError.
   */
  session: Session;
  wallet: Signer;
  /** Defaults to cfg.directoryUrl with cfg.fetchImpl. */
  directory?: DirectoryClient;
  /**
   * Turnkey client stamping with the user's own credential (passkey or session key), never
   * DIMO's: accounts refuses a deletion DIMO's API key stamped. It reads the sub-org's wallet
   * accounts and stamps the DELETE_SUB_ORGANIZATION; it never submits anything to Turnkey.
   */
  turnkeyWithUserStamper: TurnkeyClient;
  /** The sub-org that holds the wallet. Checked (getWalletAccounts) before anything is signed. */
  subOrganizationId: string;
  /** Required, no default. See deleteAccount for what each value risks. */
  deleteWithoutExport: boolean;
  /**
   * The person's cars context (a CarsContext will do: the gate reads its person, directory and
   * org host). Required once any entry of the DID's verified log names a `dimo_org_host` (the
   * person opened a repository, so may hold cars), else UsageError `cars_required`; whenever it is
   * passed, the gate runs. Before anything is signed, deleteAccount throws CarsActiveError while a
   * car blocks (see blockingCars: one the person controls, one whose rotation key the sub-org
   * holds, or one the directory does not show yet), since deleting the sub-org destroys the
   * custody keys that are each car's only rotation keys.
   */
  cars?: CarsGateContext;
}

export interface ResumeDeleteOptions {
  /** Defaults to cfg.directoryUrl with cfg.fetchImpl. */
  directory?: DirectoryClient;
  /**
   * Needed only when stepsDone lacks "accounts": a session for pending.did with scope
   * `approve`, signed in with the wallet (`fragment: "wallet"`), as for deleteAccount.
   */
  session?: Session;
  /**
   * Needed only when stepsDone lacks "accounts": the user's own Turnkey stamper, as for
   * deleteAccount, to stamp a fresh DELETE_SUB_ORGANIZATION.
   */
  turnkeyWithUserStamper?: TurnkeyClient;
  /**
   * Needed when stepsDone lacks "accounts", in the same cases as deleteAccount's `cars`: the
   * gate runs again before the fresh stamp, so a car added or received since deleteAccount
   * stops the deletion (CarsActiveError) before the sub-org that holds its custody key goes.
   */
  cars?: CarsGateContext;
}

/** Every DID a text names, whole (not the start of a longer token). */
const DIDS_IN_TEXT = new RegExp(`${DID_SOURCE}(?![A-Za-z0-9])`, "g");

/** The well-formed DIDs of an `orgs` value: strings and `{ did }` objects; anything else is skipped. */
function didsOf(orgs: unknown): string[] {
  if (!Array.isArray(orgs)) return [];
  return orgs
    .map((o: unknown) => (isObject(o) ? o.did : o))
    .filter((d): d is string => typeof d === "string" && DID_RE.test(d));
}

/**
 * The org DIDs of a 409 `sole_org_admin` body, from the first of these that yields any:
 * the error object's `orgs`, the body's own `orgs`, the DIDs the message names. An `orgs`
 * entry is a DID string or an object with a `did`.
 */
function soleAdminOrgs(body: unknown, message: string): string[] {
  const b = isObject(body) ? body : {};
  const e = isObject(b.error) ? b.error : {};
  const fromError = didsOf(e.orgs);
  const dids = fromError.length ? fromError : didsOf(b.orgs);
  return [...new Set(dids.length ? dids : (message.match(DIDS_IN_TEXT) ?? []))];
}

/** SoleOrgAdminError from DELETE /me's 409 `sole_org_admin` (`err` was read from a clone of `res`). */
async function soleOrgAdmin(res: Response, err: AccountsError): Promise<SoleOrgAdminError> {
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    body = undefined;
  }
  const message = err.message.replace(/^sole_org_admin: /, "");
  return new SoleOrgAdminError(err.status, message, soleAdminOrgs(body, message), err.retryAfterSeconds);
}

/**
 * The account's ACTIVITY_TYPE_DELETE_SUB_ORGANIZATION, stamped by the user's own stamper and
 * not sent (accounts forwards it). timestampMs is the device clock corrected by the
 * session's clockOffsetMs: accounts refuses one more than an hour from its own clock.
 */
async function stampDeletion(
  turnkey: TurnkeyClient,
  session: Session,
  pending: PendingDeletion
): Promise<StampedRequest> {
  const signed = await turnkey.stampDeleteSubOrganization({
    type: "ACTIVITY_TYPE_DELETE_SUB_ORGANIZATION",
    timestampMs: String(serverNow(session.clockOffsetMs).getTime()),
    organizationId: pending.subOrganizationId,
    parameters: { deleteWithoutExport: pending.deleteWithoutExport },
  });
  return {
    url: signed.url,
    body: signed.body,
    stamp: { stampHeaderName: signed.stamp.stampHeaderName, stampHeaderValue: signed.stamp.stampHeaderValue },
  };
}

/**
 * A DELETE /me failure that leaves the deletion to finish later: the outcome is unknown (a
 * 5xx; 503 `unavailable` means Turnkey did not complete it and the account is kept), or
 * accounts asked for a retry (429, or a 409 with Retry-After: "org creation in progress").
 * A 409 without Retry-After is final.
 */
const retryable = (err: AccountsError): boolean =>
  err.status >= 500 || err.status === 429 || (err.status === 409 && err.retryAfterSeconds !== undefined);

/**
 * Stamp a fresh DELETE_SUB_ORGANIZATION and send it in DELETE /api/v2/me. 204 means Turnkey
 * deleted the sub-org and accounts its rows (or that accounts has no account for the DID).
 * A stamper failure, a network error and a retryable status (see `retryable`) are
 * DeleteIncompleteError with "accounts" not done. 409 `sole_org_admin` is SoleOrgAdminError.
 * Any other status (400 `bad_request`, 401, a 409 without Retry-After, a 404) is the
 * AccountsError: nothing was deleted, and nothing is resumable.
 */
async function forgetAccount(
  cfg: SdkConfig,
  session: Session,
  turnkey: TurnkeyClient,
  pending: PendingDeletion
): Promise<PendingDeletion> {
  let signed: StampedRequest;
  try {
    signed = await stampDeletion(turnkey, session, pending);
  } catch (err) {
    throw new DeleteIncompleteError(pending, err);
  }
  let res: Response;
  try {
    res = await authedFetch(cfg, session)(`${normalizeUrl(cfg.accountsUrl)}/api/v2/me`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedDeleteSubOrganizationRequest: signed }),
    });
  } catch (err) {
    if (err instanceof NetworkError) throw new DeleteIncompleteError(pending, err);
    throw err;
  }
  if (!res.ok) {
    const err = await AccountsError.fromResponse(res.clone());
    if (res.status === 409 && err.code === "sole_org_admin") throw await soleOrgAdmin(res, err);
    if (retryable(err)) throw new DeleteIncompleteError(pending, err);
    throw err;
  }
  return { ...pending, stepsDone: [...pending.stepsDone, "accounts"] };
}

/** True when the verified log already ends with this tombstone. */
async function tombstoneApplied(directory: DirectoryClient, did: string, tombstoneCid: string): Promise<boolean> {
  try {
    return (await directory.auditLog(did)).at(-1)!.cid === tombstoneCid;
  } catch {
    return false;
  }
}

/** True when the tombstone's signature verifies under one of `rotationKeys`. */
function tombstoneVerifies(tombstone: Operation, rotationKeys: readonly string[]): boolean {
  const { sig, ...unsigned } = tombstone;
  const payload = encodeSigningPayload(unsigned);
  return rotationKeys.some((k) => verifyOpSignature(payload, sig, k));
}

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Throw TurnkeyError `sub_org_mismatch` unless the sub-org holds an Ethereum account with
 * the wallet's address. A wrong subOrganizationId is caught here, before anything is signed,
 * rather than as accounts' 400 after the tombstone is.
 */
function assertHoldsWallet(accounts: readonly WalletAccount[], subOrganizationId: string, walletAddress: string): void {
  const holds = accounts.some(
    (a) => a.addressFormat === "ADDRESS_FORMAT_ETHEREUM" && sameAddress(a.address, walletAddress)
  );
  if (!holds) {
    throw new TurnkeyError(
      "sub_org_mismatch",
      `sub-organization ${subOrganizationId} holds no Ethereum account ${walletAddress} (this DID's wallet); refusing to delete it`
    );
  }
}

/** The lowercase Ethereum addresses of a sub-org's accounts: the keys deleting it destroys. */
const ethAddresses = (accounts: readonly WalletAccount[]): ReadonlySet<string> =>
  new Set(accounts.filter((a) => a.addressFormat === "ADDRESS_FORMAT_ETHEREUM").map((a) => a.address.toLowerCase()));

/**
 * CarsActiveError while a car blocks (blockingCars), before anything is signed or stamped. A DID
 * whose verified log never named a `dimo_org_host` never opened a repository, so holds no car and
 * needs no `cars`; one that did needs them, for this DID (UsageError `cars_required`). Whenever
 * `cars` is passed the gate runs. `custody` lists the sub-org's Ethereum addresses; it is called
 * only when a car's opening does not settle it.
 */
async function assertNoActiveCars(
  did: string,
  log: readonly AuditEntry[],
  cars: CarsGateContext | undefined,
  custody: () => Promise<ReadonlySet<string>>
): Promise<void> {
  const repository = log.some((e) => Object.hasOwn(e.operation.services, ORG_HOST_SERVICE));
  if (!repository && cars === undefined) return;
  if (!cars || cars.person !== did) {
    throw new UsageError(
      "cars_required",
      `${did} has opened a repository, so it may hold cars: pass its cars context (person ${did}) as \`cars\``
    );
  }
  const blocking = await blockingCars(cars, custody, { repository });
  if (Object.keys(blocking).length > 0) throw new CarsActiveError(blocking);
}

/**
 * Run right before DELETE /me, which destroys the wallet: the tombstone must still be able
 * to apply, or the DID would stay active with no wallet to deactivate it. Against the
 * verified log, the head must be the cid it was signed against (or already be this
 * tombstone), else DeleteHeadMovedError; and its signature must verify under a rotation key
 * of that state, else DeleteIncompleteError `tombstone_signature_invalid`.
 */
async function assertTombstoneCanApply(pending: PendingDeletion, directory: DirectoryClient): Promise<AuditEntry[]> {
  let log: AuditEntry[];
  try {
    log = await directory.auditLog(pending.did);
  } catch (err) {
    throw new DeleteIncompleteError(pending, err);
  }
  const headCid = log.at(-1)!.cid;
  if (headCid !== pending.prevCid && headCid !== computeCid(pending.signedTombstone)) {
    throw new DeleteHeadMovedError(
      pending,
      new HeadMovedError(`head is ${headCid}; the tombstone was signed against ${pending.prevCid}`)
    );
  }
  const signedAgainst = log.find((e) => e.cid === pending.prevCid);
  if (!signedAgainst || !tombstoneVerifies(pending.signedTombstone, signedAgainst.operation.rotationKeys)) {
    throw new DeleteIncompleteError(
      pending,
      new PolicyError(
        "proof_invalid",
        "the signed tombstone does not verify under a rotation key of the head it was signed against"
      ),
      "tombstone_signature_invalid"
    );
  }
  return log;
}

/** Submit the tombstone, unless stepsDone records it. Never calls accounts or Turnkey, and never signs. */
async function submitTombstone(pending: PendingDeletion, directory: DirectoryClient): Promise<PendingDeletion> {
  if (pending.stepsDone.includes("tombstone")) return pending;
  try {
    await directory.submit(pending.did, pending.signedTombstone);
  } catch (err) {
    // Applied only if the verified head is this exact tombstone (a lost response, or a
    // 400 "deactivated" on resubmission). did-directory's resolve answers 410 for any
    // document error, so it proves nothing.
    if (!(await tombstoneApplied(directory, pending.did, computeCid(pending.signedTombstone)))) {
      throw err instanceof HeadMovedError
        ? new DeleteHeadMovedError(pending, err)
        : new DeleteIncompleteError(pending, err);
    }
  }
  return { ...pending, stepsDone: [...pending.stepsDone, "tombstone"] };
}

/**
 * Delete the account: the Turnkey sub-org (with the wallet), accounts' rows, and the DID.
 * `opts.session` must carry scope `approve`, which dauth grants only to a rotation key:
 * sign in with the wallet (`fragment: "wallet"`), not a device key.
 *
 * 0. check that `subOrganizationId` holds an Ethereum account with the wallet's address
 *    (TurnkeyError `sub_org_mismatch` otherwise, before anything is signed), and, for a DID
 *    that opened a repository (or whenever `opts.cars` is passed), that no car blocks
 *    (CarsActiveError names them, with why: deal with each, then call deleteAccount again);
 * 1. sign the tombstone (once) against the verified head, with the wallet, while the
 *    sub-org that holds it still exists;
 * 2. re-read the verified head and stamp ACTIVITY_TYPE_DELETE_SUB_ORGANIZATION with
 *    `turnkeyWithUserStamper` (stamped, not sent);
 * 3. DELETE /api/v2/me with `{ signedDeleteSubOrganizationRequest }`: accounts forwards it
 *    to Turnkey and, once Turnkey completes it, deletes its own rows (204);
 * 4. submit the tombstone.
 *
 * `deleteWithoutExport` is required. With `false`, Turnkey refuses unless the wallets and
 * keys were exported: accounts answers 400 `bad_request` "Could not delete the account",
 * thrown as AccountsError, and nothing is deleted; export the keys, then call deleteAccount
 * again. With `true`, the keys and every asset they control (including the smart account's
 * keys) are lost forever.
 *
 * Returns the completed PendingDeletion (stepsDone ["accounts", "tombstone"]). After
 * signing:
 * - DeleteIncompleteError (`retryAfterSeconds` when accounts sent Retry-After) carries a
 *   PendingDeletion for resumeDelete: DELETE /me's outcome unknown or temporarily refused
 *   (network error, 5xx, 429, 409 "org creation in progress"), or the tombstone not
 *   submitted;
 * - DeleteHeadMovedError: the head moved (see there);
 * - SoleOrgAdminError (409 `sole_org_admin`, `orgs` lists the org DIDs): the account is the
 *   only admin of those orgs; give each another admin, then call deleteAccount again;
 * - AccountsError, for any other DELETE /me failure (400, 401, a 409 without Retry-After):
 *   nothing was deleted; start over.
 */
export async function deleteAccount(cfg: SdkConfig, opts: DeleteAccountOptions): Promise<PendingDeletion> {
  const { session, wallet } = opts;
  requireScopes(session, ["approve"], "account deletion");
  const directory = directoryFor(cfg, opts.directory);
  const did = session.did;
  const log = await directory.auditLog(did);
  const { cid: prevCid, operation: headOp } = log.at(-1)!;
  if (headOp.type === "plc_tombstone") throw new DeactivatedError(did);
  if (!headOp.rotationKeys.includes(wallet.didKey)) {
    throw new PolicyError("rotation_locked", "wallet is not a rotation key of this DID");
  }
  // 0. The sub-org must hold this wallet, and no car may block, before anything is signed.
  const accounts = await listWalletAccounts(opts.turnkeyWithUserStamper, opts.subOrganizationId);
  assertHoldsWallet(accounts, opts.subOrganizationId, ethAddressFromDidKey(wallet.didKey));
  await assertNoActiveCars(did, log, opts.cars, async () => ethAddresses(accounts));
  // 1. Sign, don't submit: the wallet lives in the sub-org step 3 deletes.
  const unsigned = buildTombstone(prevCid);
  const signedTombstone: Operation = {
    ...unsigned,
    sig: await wallet.sign(encodeSigningPayload(unsigned)),
  };
  const pending: PendingDeletion = {
    did,
    subOrganizationId: opts.subOrganizationId,
    signedTombstone,
    prevCid,
    stepsDone: [],
    deleteWithoutExport: opts.deleteWithoutExport,
  };
  // 2 and 3. Never destroy the wallet for a tombstone that cannot apply.
  await assertTombstoneCanApply(pending, directory);
  const forgotten = await forgetAccount(cfg, session, opts.turnkeyWithUserStamper, pending);
  // 4.
  return submitTombstone(forgotten, directory);
}

/**
 * Finish a saved PendingDeletion (with its stored deleteWithoutExport). Never signs the
 * tombstone again.
 *
 * While stepsDone lacks "accounts" it needs `opts.session` (for pending.did, scope
 * `approve`) and `opts.turnkeyWithUserStamper`, else UsageError `session_required` (calling
 * deleteAccount again also works), and `opts.cars` as deleteAccount does. It re-reads the
 * verified head (DeleteHeadMovedError if it moved, `tombstone_signature_invalid` if the stored
 * tombstone does not verify), runs the car gate again (CarsActiveError for a car added or
 * received since; the sub-org is read only if a car needs the custody check), stamps a
 * fresh DELETE_SUB_ORGANIZATION (a stamp is good for an hour) and sends DELETE /me again,
 * with deleteAccount's answers: a retry after a lost 204 is a 204 too, since accounts finds
 * the sub-org already gone. SoleOrgAdminError and AccountsError leave `pending` as it was.
 * Then it submits the tombstone, which needs neither.
 */
export async function resumeDelete(
  cfg: SdkConfig,
  pending: PendingDeletion,
  opts: ResumeDeleteOptions
): Promise<PendingDeletion> {
  const directory = directoryFor(cfg, opts.directory);
  let state = pending;
  if (!state.stepsDone.includes("accounts")) {
    const { session, turnkeyWithUserStamper } = opts;
    if (!session || session.did !== pending.did || !turnkeyWithUserStamper) {
      throw new UsageError(
        "session_required",
        "DELETE /api/v2/me has not completed: pass a session for this DID with scope 'approve' and turnkeyWithUserStamper (or call deleteAccount again)"
      );
    }
    requireScopes(session, ["approve"], "account deletion");
    const log = await assertTombstoneCanApply(state, directory);
    const subOrg = state.subOrganizationId;
    await assertNoActiveCars(pending.did, log, opts.cars, async () =>
      ethAddresses(await listWalletAccounts(turnkeyWithUserStamper, subOrg))
    );
    state = await forgetAccount(cfg, session, turnkeyWithUserStamper, state);
  }
  return submitTombstone(state, directory);
}
