import { decodeDidKey } from "./didkey.js";
import { InvalidAppProfileError, PolicyError } from "./errors.js";
import { isValidFragment } from "./policy.js";
import type { UnsignedOperation } from "./types.js";

/**
 * An app DID's profile lives in its services (did-directory's pkg/app):
 *
 *   "dimo_app":        {"type": "DimoApp",         "endpoint": "<name>"}
 *   "dimo_redirect_1": {"type": "DimoRedirectUri", "endpoint": "<uri>"}
 *   ... up to "dimo_redirect_10"
 *
 * The directory enforces these rules on every operation it accepts; the SDK applies the same
 * ones when building (buildAppGenesis, buildAppUpdate, assertAppDid) and reading (appProfile).
 */
export const APP_SERVICE_ID = "dimo_app";
export const APP_SERVICE_TYPE = "DimoApp";
export const REDIRECT_SERVICE_TYPE = "DimoRedirectUri";
export const MAX_REDIRECT_URIS = 10;

const MAX_NAME_CODE_POINTS = 64;
const MAX_REDIRECT_URI_BYTES = 512;
/** dimo_redirect_1 to dimo_redirect_10, no leading zero. */
const REDIRECT_ID = /^dimo_redirect_([1-9]|10)$/;

/** The service id of the n-th redirect URI, n from 1. */
export const redirectServiceId = (n: number): string => `dimo_redirect_${n}`;

/** True for dimo_redirect_1 to dimo_redirect_10. */
export const isRedirectServiceId = (id: string): boolean => REDIRECT_ID.test(id);

/** An app's published name and redirect URIs, the redirects in id order (dimo_redirect_1 first). */
export type AppProfile = { name: string; redirectUris: string[] };

// Unicode property escapes, so the categories are the ones Go's unicode package uses.
const SURROGATE = /\p{Cs}/u;
/** Go's strings.TrimSpace trims unicode.IsSpace, which is the White_Space property. */
const EDGE_SPACE = /^\p{White_Space}|\p{White_Space}$/u;
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const LEADING_MARK = /^\p{M}/u;
const MARK_RUN = /\p{M}{5}/u;
/** Blank-looking fillers: Hangul choseong, jungseong, letter and halfwidth fillers, and the braille blank. */
const FILLER = /[\u115f\u1160\u3164\uffa0\u2800]/u;

/**
 * The app name rule. Returns null for a valid name, else why it is not: valid UTF-8 (no lone
 * surrogate) of 1 to 64 Unicode code points, equal to its own trim (no leading or trailing
 * White_Space), no code point in category Cc, Cf (bidi overrides and zero-width characters
 * among them), Zl or Zp, at least one letter (L*) or number (N*), no mark (M*) first, at most
 * 4 marks in a row, and none of the blank-looking fillers U+115F, U+1160, U+3164, U+FFA0 and
 * U+2800.
 */
export function validateAppName(name: string): string | null {
  if (typeof name !== "string") return "app name must be a string";
  if (SURROGATE.test(name)) return "app name must be valid UTF-8 (it has a lone surrogate)";
  const n = [...name].length;
  if (n < 1 || n > MAX_NAME_CODE_POINTS) return `app name must be 1 to ${MAX_NAME_CODE_POINTS} characters, got ${n}`;
  if (EDGE_SPACE.test(name)) return "app name must not start or end with whitespace";
  const bad = FORBIDDEN.exec(name);
  if (bad) {
    const cp = bad[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `app name must not contain the control or format character U+${cp}`;
  }
  if (!LETTER_OR_NUMBER.test(name)) return "app name must contain a letter or a number";
  if (LEADING_MARK.test(name)) return "app name must not start with a combining mark";
  if (MARK_RUN.test(name)) return "app name must not have more than 4 combining marks in a row";
  const filler = FILLER.exec(name);
  if (filler) {
    const cp = filler[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `app name must not contain the blank filler U+${cp}`;
  }
  return null;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const OCTET = /^(?:0|[1-9][0-9]{0,2})$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A last label a browser reads as a number (WHATWG "ends in a number"): all digits, or 0x and hex digits. */
const NUMERIC_LABEL = /^(?:[0-9]+|0x[0-9a-f]*)$/;
const PORT = /^[1-9][0-9]{0,4}$/;
/** A path or query character: the RFC 3986 pchar set, or a %HH escape. */
const PATH = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/;
const QUERY = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;

const isIpv4 = (host: string): boolean => {
  const octets = host.split(".");
  return octets.length === 4 && octets.every((o) => OCTET.test(o) && Number(o) <= 255);
};

/** A lower-case DNS name: 1 to 253 chars, labels of 1 to 63 [a-z0-9-] not starting or ending with '-', last label neither all digits nor 0x and hex digits. */
const isDnsName = (host: string): boolean => {
  if (host.length < 1 || host.length > 253) return false;
  const labels = host.split(".");
  return labels.every((l) => DNS_LABEL.test(l)) && !NUMERIC_LABEL.test(labels[labels.length - 1]!);
};

/**
 * The redirect URI rule, shared with did-directory (pkg/app ValidateRedirectURI) through
 * test/fixtures/redirect-uris.json. Returns null for a valid URI, else why it is not.
 *
 * `<scheme>://<host>[:<port>][<path>][?<query>]`, 1 to 512 UTF-8 bytes, no fragment, no
 * userinfo. The scheme is lower-case `https`, or `http` only when the host is `localhost`,
 * `127.0.0.1` or `[::1]`. The host is a lower-case DNS name (labels of [a-z0-9-], 1 to 63
 * chars, not starting or ending with '-', 1 to 253 chars in all, no empty label, no trailing
 * dot, last label neither all digits nor `0x` followed by zero or more hex digits, which a
 * browser reads as an IPv4 number), an IPv4 address (four decimal octets 0 to 255, no leading
 * zeros), or exactly `[::1]`. The port is 1 to 5 digits, no leading zero, 1 to 65535. The path
 * is empty or '/' then A-Z a-z 0-9 - . _ ~ ! $ & ' ( ) * + , ; = : @ / or %HH; the query is
 * '?' then those characters plus '?'. An `xn--` label is not checked for valid Punycode: a
 * browser refuses an invalid one, so such a URI can be registered but never used (it fails
 * closed). A browser never rewrites the scheme or the host of an accepted URI; it may drop a
 * default port, resolve dot segments, add '/' to an empty path and percent-encode `'` in the
 * query. None of that matters: the login compares the raw string the app sends with the
 * published one, and nothing is normalized here.
 */
export function validateRedirectUri(uri: string): string | null {
  if (typeof uri !== "string") return "redirect URI must be a string";
  const bytes = new TextEncoder().encode(uri).length;
  if (bytes < 1 || bytes > MAX_REDIRECT_URI_BYTES) {
    return `redirect URI must be 1 to ${MAX_REDIRECT_URI_BYTES} bytes, got ${bytes}`;
  }
  if (uri.includes("#")) return "redirect URI must not contain a fragment";
  let plain: boolean;
  if (uri.startsWith("https://")) plain = false;
  else if (uri.startsWith("http://")) plain = true;
  else return "redirect URI must start with the lower-case https:// (or http:// on localhost, 127.0.0.1 or [::1])";
  const rest = uri.slice(plain ? 7 : 8);
  const queryAt = rest.indexOf("?");
  const beforeQuery = queryAt < 0 ? rest : rest.slice(0, queryAt);
  const query = queryAt < 0 ? null : rest.slice(queryAt + 1);
  const slash = beforeQuery.indexOf("/");
  const authority = slash < 0 ? beforeQuery : beforeQuery.slice(0, slash);
  const path = slash < 0 ? "" : beforeQuery.slice(slash);
  if (authority.includes("@")) return "redirect URI must not have userinfo";
  let host = authority;
  let port: string | null = null;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    host = close < 0 ? authority : authority.slice(0, close + 1);
    if (close >= 0 && close + 1 < authority.length) {
      if (authority[close + 1] !== ":") return "redirect URI has an invalid host";
      port = authority.slice(close + 2);
    }
  } else {
    const colon = authority.indexOf(":");
    if (colon >= 0) {
      host = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    }
  }
  if (host === "") return "redirect URI must have a host";
  if (host.startsWith("[")) {
    if (host !== "[::1]") return "redirect URI may use an IPv6 literal only as [::1]";
  } else if (!isIpv4(host) && !isDnsName(host)) {
    return "redirect URI host must be a lower-case DNS name or an IPv4 address";
  }
  if (port !== null && (!PORT.test(port) || Number(port) > 65535)) {
    return "redirect URI port must be 1 to 65535, with no leading zero";
  }
  if (plain && !LOOPBACK.has(host)) return "redirect URI may use http only on localhost, 127.0.0.1 or [::1]";
  if (!PATH.test(path))
    return "redirect URI path may only have A-Z a-z 0-9 - . _ ~ ! $ & ' ( ) * + , ; = : @ / and %HH escapes";
  if (query !== null && !QUERY.test(query))
    return "redirect URI query may only have the path characters, '?' and %HH escapes";
  return null;
}

type Service = { id: string; type: unknown; endpoint: unknown };

/**
 * did-directory's ValidateServices: null when `services` carry no app service or all the
 * rules hold, else why not. The id dimo_app goes with the type DimoApp and the other way
 * round, the ids dimo_redirect_1 to _10 with the type DimoRedirectUri and the other way round;
 * the name and every redirect URI are valid, the redirects are distinct, a redirect needs
 * dimo_app, and a controlled DID carries none of them. Other services are not checked.
 */
function checkAppServices(services: readonly Service[], controlled: boolean): string | null {
  let name: Service | undefined;
  const redirects: Service[] = [];
  for (const s of services) {
    const isApp = s.id === APP_SERVICE_ID;
    const isRedirect = isRedirectServiceId(s.id);
    if (isApp !== (s.type === APP_SERVICE_TYPE)) {
      return `service ${JSON.stringify(s.id)}: the id ${APP_SERVICE_ID} and the type ${APP_SERVICE_TYPE} go together`;
    }
    if (isRedirect !== (s.type === REDIRECT_SERVICE_TYPE)) {
      return `service ${JSON.stringify(s.id)}: the ids dimo_redirect_1 to dimo_redirect_${MAX_REDIRECT_URIS} and the type ${REDIRECT_SERVICE_TYPE} go together`;
    }
    if (isApp) name = s;
    else if (isRedirect) redirects.push(s);
  }
  if (name === undefined && redirects.length === 0) return null;
  if (controlled) return "a controlled DID cannot carry an app profile";
  if (name === undefined) return `a redirect URI needs the ${APP_SERVICE_ID} service`;
  const nameError = validateAppName(name.endpoint as string);
  if (nameError !== null) return nameError;
  const seen = new Set<unknown>();
  for (const r of redirects) {
    const uriError = validateRedirectUri(r.endpoint as string);
    if (uriError !== null) return `service ${JSON.stringify(r.id)}: ${uriError}`;
    if (seen.has(r.endpoint)) return `service ${JSON.stringify(r.id)}: duplicate redirect URI`;
    seen.add(r.endpoint);
  }
  return null;
}

const opServices = (op: Pick<UnsignedOperation, "services">): Service[] =>
  Object.entries(op.services).map(([id, s]) => ({ id, type: s.type, endpoint: s.endpoint }));

function readProfile(services: readonly Service[]): AppProfile {
  const byId = new Map(services.map((s) => [s.id, s.endpoint as string]));
  const redirectUris: string[] = [];
  for (let n = 1; n <= MAX_REDIRECT_URIS; n++) {
    const uri = byId.get(redirectServiceId(n));
    if (uri !== undefined) redirectUris.push(uri);
  }
  return { name: byId.get(APP_SERVICE_ID)!, redirectUris };
}

/** A resolved DID document (DirectoryClient.resolve), or anything with its `service` list. */
export type AppProfileDocument = {
  service?: readonly { id: string; type: string; serviceEndpoint: unknown }[] | null;
  /** did-directory sets it on a controlled DID (a car). */
  dimoControl?: unknown;
};

/**
 * The app profile a DID publishes: `{ name, redirectUris }` (redirects in id order), or null
 * when it has no `dimo_app` service. Throws InvalidAppProfileError when the profile is present
 * but breaks the rules (a bad name or URI, a duplicate redirect, an id and type that don't go
 * together, app services on a controlled DID). Reads a resolved document (service ids `#dimo_app`,
 * with or without the '#'), as did-directory's operation.AppProfile does, or an operation's
 * `services` map.
 */
export function appProfile(
  source: AppProfileDocument | Pick<UnsignedOperation, "services" | "controlCommitment">
): AppProfile | null {
  let services: Service[];
  let controlled: boolean;
  if ("services" in source) {
    services = opServices(source);
    controlled = source.controlCommitment !== undefined;
  } else {
    const list: unknown = source.service ?? [];
    if (!Array.isArray(list)) throw new InvalidAppProfileError("the document's service is not a list");
    services = [];
    for (const entry of list as unknown[]) {
      const e = entry as { id?: unknown; type?: unknown; serviceEndpoint?: unknown } | null;
      if (typeof e !== "object" || e === null || typeof e.id !== "string") continue;
      services.push({ id: e.id.replace(/^#/, ""), type: e.type, endpoint: e.serviceEndpoint });
    }
    controlled = source.dimoControl !== undefined && source.dimoControl !== null;
  }
  if (!services.some((s) => s.id === APP_SERVICE_ID)) return null;
  const ids = new Set<string>();
  for (const s of services) {
    if (ids.has(s.id)) throw new InvalidAppProfileError(`service ${JSON.stringify(s.id)} is listed twice`);
    ids.add(s.id);
  }
  const why = checkAppServices(services, controlled);
  if (why !== null) throw new InvalidAppProfileError(why);
  return readProfile(services);
}

function checkKey(key: string, what: string): void {
  try {
    decodeDidKey(key);
  } catch {
    throw new PolicyError("key_invalid", `invalid did:key for ${what}`);
  }
}

/**
 * App-DID policy: a plc_operation with no control commitment (an app is an uncontrolled DID),
 * at least one rotation key and one verification method, every key a did:key and every
 * fragment valid, and a valid app profile (`dimo_app`, optional `dimo_redirect_1` to `_10`)
 * under the rules appProfile reads with. Other keys and services are allowed beside it.
 * The person and org policies are unchanged and still refuse every app service.
 */
export function assertAppDid(op: UnsignedOperation): void {
  if (op.type !== "plc_operation") {
    throw new PolicyError("app_profile_invalid", "an app DID operation must be a plc_operation");
  }
  if (op.controlCommitment !== undefined) {
    throw new PolicyError("services_not_allowed", "a controlled DID cannot carry an app profile");
  }
  if (op.rotationKeys.length === 0) throw new PolicyError("rotation_keys", "an app DID needs a rotation key");
  op.rotationKeys.forEach((key, i) => checkKey(key, `rotation key [${i}]`));
  const methods = Object.entries(op.verificationMethods);
  if (methods.length === 0) {
    throw new PolicyError("methods_required", "an app DID needs at least one verification method");
  }
  for (const [fragment, key] of methods) {
    if (!isValidFragment(fragment)) throw new PolicyError("fragment_invalid", `invalid fragment: ${fragment}`);
    checkKey(key, `fragment ${fragment}`);
  }
  const services = opServices(op);
  const why = checkAppServices(services, false);
  if (why !== null) throw new PolicyError("app_profile_invalid", why);
  if (!Object.hasOwn(op.services, APP_SERVICE_ID)) {
    throw new PolicyError("app_profile_invalid", `an app DID must carry the ${APP_SERVICE_ID} service`);
  }
}
