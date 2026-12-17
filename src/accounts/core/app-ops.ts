import {
  APP_SERVICE_ID,
  APP_SERVICE_TYPE,
  assertAppDid,
  isRedirectServiceId,
  MAX_REDIRECT_URIS,
  REDIRECT_SERVICE_TYPE,
  redirectServiceId,
  validateAppName,
  validateRedirectUri,
} from "./app-policy.js";
import { PolicyError } from "./errors.js";
import type { UnsignedOperation } from "./types.js";

type Services = UnsignedOperation["services"];

/** The redirect services for `uris`, numbered from dimo_redirect_1. */
function redirectServices(uris: readonly string[]): Services {
  if (uris.length > MAX_REDIRECT_URIS) {
    throw new PolicyError("app_profile_invalid", `at most ${MAX_REDIRECT_URIS} redirect URIs, got ${uris.length}`);
  }
  const services: Services = {};
  uris.forEach((uri, i) => {
    services[redirectServiceId(i + 1)] = { type: REDIRECT_SERVICE_TYPE, endpoint: uri };
  });
  return services;
}

/**
 * App genesis: the app's own DID, publishing its name as `dimo_app` and its redirect URIs as
 * `dimo_redirect_1` to `dimo_redirect_<n>` (at most 10, in the order given). `rotationKeys`
 * sign the DID's next operations; `verificationMethods` needs at least one key, and `#signing`
 * is the key `/exchange` client assertions use. Throws PolicyError (assertAppDid) when the
 * result breaks the app-DID policy, `app_profile_invalid` for the name or URIs.
 */
export function buildAppGenesis(args: {
  rotationKeys: readonly string[];
  verificationMethods: Readonly<Record<string, string>>;
  name: string;
  redirectUris: readonly string[];
}): UnsignedOperation {
  const op: UnsignedOperation = {
    type: "plc_operation",
    rotationKeys: [...args.rotationKeys],
    verificationMethods: { ...args.verificationMethods },
    alsoKnownAs: [],
    services: {
      [APP_SERVICE_ID]: { type: APP_SERVICE_TYPE, endpoint: args.name },
      ...redirectServices(args.redirectUris),
    },
    prev: null,
  };
  assertAppDid(op);
  return op;
}

/**
 * An app-ish service: id `dimo_app`, an id `dimo_redirect_<digits>` (the out-of-range 0, 11 or
 * 01 included), or the type DimoApp or DimoRedirectUri under any id. Replacing the profile
 * removes every one, so a mis-typed or out-of-range app service is repairable.
 */
const isAppish = (id: string, s: { type: string }): boolean =>
  id === APP_SERVICE_ID ||
  /^dimo_redirect_[0-9]+$/.test(id) ||
  s.type === APP_SERVICE_TYPE ||
  s.type === REDIRECT_SERVICE_TYPE;

/** Classification counts only `dimo_app` and `dimo_redirect_1` to `_10` (as did-directory does), not the wider isAppish set. */
const hasAppService = (head: UnsignedOperation): boolean =>
  Object.keys(head.services).some((id) => id === APP_SERVICE_ID || isRedirectServiceId(id));

/**
 * Classifies a head without validating its current profile, so a profile that breaks the rules
 * can be repaired. An app: a plc_operation with no control commitment and at least one app
 * service `dimo_app` or `dimo_redirect_1` to `_10` of any validity; other keys and services may sit
 * beside it. A plain DID: a plc_operation with no control commitment, no services at all and
 * no `#wallet` or `#dimo_org` key. Anything else is PolicyError:
 * `services_not_allowed` for a car, `app_profile_invalid` otherwise.
 */
function assertAppHead(head: UnsignedOperation): void {
  if (head.type !== "plc_operation") {
    throw new PolicyError("app_profile_invalid", "a deactivated DID cannot take an app profile");
  }
  if (head.controlCommitment !== undefined) {
    throw new PolicyError("services_not_allowed", "a controlled DID cannot carry an app profile");
  }
  // An app head keeps the app-DID policy as it is (other keys and services may sit beside the
  // profile; assertAppDid checks the keys on the result). Only a plain DID must carry no
  // #wallet or #dimo_org, which would make it a person's or an org's.
  if (hasAppService(head)) return;
  for (const fragment of ["wallet", "dimo_org"]) {
    if (Object.hasOwn(head.verificationMethods, fragment)) {
      throw new PolicyError(
        "app_profile_invalid",
        `a DID with #${fragment} is a person's or an org's and cannot take an app profile; an app is its own DID`
      );
    }
  }
  if (Object.keys(head.services).length > 0) {
    throw new PolicyError("app_profile_invalid", "only a DID with no services can take its first app profile");
  }
}

/** The head's own name, or why it cannot be kept. */
function keptNameError(head: UnsignedOperation): string | null {
  const name = head.services[APP_SERVICE_ID];
  if (name === undefined) return "the app has no name; pass a name";
  if (name.type !== APP_SERVICE_TYPE) return `the app's ${APP_SERVICE_ID} service has the wrong type; pass a name`;
  const why = validateAppName(name.endpoint);
  return why === null ? null : `the app's current name is invalid (${why}); pass a name`;
}

const REDIRECT_FIX = "; pass redirectUris, or [] to clear them";

/** The head's own redirect URIs in numeric order of their ids, or why they cannot all be kept. */
function keptRedirects(head: UnsignedOperation): { uris: string[] } | { error: string } {
  const kept: { n: number; uri: string }[] = [];
  const seen = new Set<string>();
  for (const [id, s] of Object.entries(head.services)) {
    const redirectLike = /^dimo_redirect_[0-9]+$/.test(id) || s.type === REDIRECT_SERVICE_TYPE;
    if (!redirectLike) continue;
    if (!isRedirectServiceId(id)) {
      return {
        error: `the app has the service ${JSON.stringify(id)}, which is not a redirect URI slot${REDIRECT_FIX}`,
      };
    }
    if (s.type !== REDIRECT_SERVICE_TYPE) return { error: `the app's ${id} service has the wrong type${REDIRECT_FIX}` };
    const why = validateRedirectUri(s.endpoint);
    if (why !== null) return { error: `the app's current ${id} is invalid (${why})${REDIRECT_FIX}` };
    if (seen.has(s.endpoint)) {
      return { error: `the app's current redirect URIs repeat ${s.endpoint}${REDIRECT_FIX}` };
    }
    seen.add(s.endpoint);
    kept.push({ n: Number(id.slice("dimo_redirect_".length)), uri: s.endpoint });
  }
  return { uris: kept.sort((x, y) => x.n - y.n).map((k) => k.uri) };
}

/**
 * Update an app's profile, or give a plain DID its first one. `currentState` is the DID's head
 * ({ cid, op }, as DirectoryClient.head returns it). It must be an app (uncontrolled, at
 * least one app service) or a plain DID (uncontrolled, no services, no `#wallet` or
 * `#dimo_org` key), so never a car, a person or an org. The head's current profile is not
 * validated, so a head whose profile breaks the rules can be repaired. `name` replaces the
 * name (a first profile needs one); `redirectUris` replaces every redirect URI (renumbered
 * from dimo_redirect_1; [] removes them all). What is left out stays as it is, and so does
 * every other key, alias and service (every app-ish service is replaced by the new profile, a
 * kept redirect set renumbered from dimo_redirect_1 in its current numeric order), but only a
 * valid name or valid redirects can stay: an omitted name that is missing, invalid or of the
 * wrong type, or an omitted redirect set with an invalid, repeated, wrong-typed or out-of-range
 * redirect URI (or a DimoRedirectUri-typed service under another id), is PolicyError
 * `app_profile_invalid` asking for it. Only the new profile is
 * validated (assertAppDid). `prev` is the head's cid.
 */
export function buildAppUpdate(
  currentState: { cid: string; op: UnsignedOperation },
  changes: { name?: string; redirectUris?: readonly string[] }
): UnsignedOperation {
  const head = currentState.op;
  assertAppHead(head);
  let name = changes.name;
  if (name === undefined) {
    const why = keptNameError(head);
    if (why !== null) throw new PolicyError("app_profile_invalid", why);
    name = head.services[APP_SERVICE_ID]!.endpoint;
  }
  let redirectUris = changes.redirectUris;
  if (redirectUris === undefined) {
    const kept = keptRedirects(head);
    if ("error" in kept) throw new PolicyError("app_profile_invalid", kept.error);
    redirectUris = kept.uris;
  }
  // Every app-ish service goes, then the new profile is written; every other service stays.
  const others = Object.entries(structuredClone(head.services)).filter(([id, s]) => !isAppish(id, s));
  const services: Services = {
    ...Object.fromEntries(others),
    [APP_SERVICE_ID]: { type: APP_SERVICE_TYPE, endpoint: name },
    ...redirectServices(redirectUris),
  };
  const op: UnsignedOperation = {
    type: "plc_operation",
    rotationKeys: [...head.rotationKeys],
    verificationMethods: { ...head.verificationMethods },
    alsoKnownAs: [...head.alsoKnownAs],
    services,
    prev: currentState.cid,
  };
  assertAppDid(op);
  return op;
}
