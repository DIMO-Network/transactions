import {
  APP_SERVICE_ID,
  APP_SERVICE_TYPE,
  assertAppDid,
  isRedirectServiceId,
  MAX_REDIRECT_URIS,
  REDIRECT_SERVICE_TYPE,
  redirectServiceId,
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
 * Update an app's profile. `currentState` is the DID's head ({ cid, op }, as
 * DirectoryClient.head returns it), which must already satisfy the app-DID policy. `name`
 * replaces the name; `redirectUris` replaces every redirect URI (renumbered from
 * dimo_redirect_1; [] removes them all). What is left out stays as it is, and so does every
 * other key, alias and service. `prev` is the head's cid. Throws PolicyError (assertAppDid)
 * when the head or the result breaks the policy.
 */
export function buildAppUpdate(
  currentState: { cid: string; op: UnsignedOperation },
  changes: { name?: string; redirectUris?: readonly string[] }
): UnsignedOperation {
  const head = currentState.op;
  assertAppDid(head);
  let services: Services = structuredClone(head.services);
  if (changes.name !== undefined) {
    services[APP_SERVICE_ID] = { type: APP_SERVICE_TYPE, endpoint: changes.name };
  }
  if (changes.redirectUris !== undefined) {
    const kept = Object.fromEntries(Object.entries(services).filter(([id]) => !isRedirectServiceId(id)));
    services = { ...kept, ...redirectServices(changes.redirectUris) };
  }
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
