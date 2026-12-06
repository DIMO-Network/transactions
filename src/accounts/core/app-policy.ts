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

/** Printable ASCII (0x21-0x7E) less the backslash. */
const PRINTABLE = /^[\x21-\x5b\x5d-\x7e]+$/;
const HEX = /^[0-9A-Fa-f]$/;
/** ASCII that Go's net/url allows unescaped in a host (and in an IPv6 zone). */
const HOST_CHAR = /^[A-Za-z0-9\-._~!$&'()*+,;=:[\]<>"]$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

/** Go's validOptionalPort: empty, or ':' and only digits (any number, any value). */
const validOptionalPort = (port: string): boolean => port === "" || /^:[0-9]*$/.test(port);

/**
 * Go's unescape check for a host ("host") or an IPv6 zone ("zone"): every '%' starts two hex
 * digits; in a host an escape is only for a non-ASCII byte or "%25"; in a zone an escaped byte
 * is a space, '%' or a byte allowed unescaped; and every other byte is allowed unescaped.
 */
function escapesOk(s: string, mode: "host" | "zone"): boolean {
  for (let i = 0; i < s.length; ) {
    if (s[i] === "%") {
      if (i + 2 >= s.length || !HEX.test(s[i + 1]!) || !HEX.test(s[i + 2]!)) return false;
      const escape = s.slice(i, i + 3);
      const v = parseInt(escape.slice(1), 16);
      if (mode === "host" && v < 0x80 && escape !== "%25") return false;
      if (mode === "zone" && escape !== "%25" && v !== 0x20 && !(v < 0x80 && HOST_CHAR.test(String.fromCharCode(v)))) {
        return false;
      }
      i += 3;
    } else {
      if (!HOST_CHAR.test(s[i]!)) return false;
      i++;
    }
  }
  return true;
}

/** An IPv6 address, as netip.ParseAddr reads one (the WHATWG URL parser's IPv6 grammar). */
function isIpv6(address: string): boolean {
  if (address === "" || !/^[0-9A-Fa-f:.]+$/.test(address)) return false;
  try {
    new URL(`http://[${address}]/`);
    return true;
  } catch {
    return false;
  }
}

/**
 * The hostname Go's url.Parse gives the authority's host[:port] (URL.Hostname: no port, no
 * brackets, unescaped), or null where url.Parse fails. Go 1.27, http and https.
 */
function goHostname(hostPort: string): string | null {
  const open = hostPort.lastIndexOf("[");
  if (open > 0) return null;
  if (open === 0) {
    const close = hostPort.lastIndexOf("]");
    if (close < 0 || !validOptionalPort(hostPort.slice(close + 1))) return null;
    const literal = hostPort.slice(1, close);
    // RFC 6874: "%25" starts a zone. The address part takes no escapes (a non-ASCII byte
    // would not parse as an address either), and only IPv6, not IPv4, may be in brackets.
    const zoneAt = literal.indexOf("%25");
    const address = zoneAt < 0 ? literal : literal.slice(0, zoneAt);
    if (address.includes("%") || !isIpv6(address)) return null;
    if (zoneAt < 0) return address;
    const zone = literal.slice(zoneAt);
    // netip.ParseAddr needs a non-empty zone after the '%' that "%25" decodes to. The
    // hostname is only compared with the loopback names, which a zoned one never is, so
    // the zone is left escaped.
    if (!escapesOk(zone, "zone") || zone === "%25") return null;
    return `${address}%${zone.slice(3)}`;
  }
  // http and https take one ':' in a host, before the port.
  const colon = hostPort.indexOf(":");
  if (colon >= 0 && !validOptionalPort(hostPort.slice(colon))) return null;
  if (!escapesOk(hostPort, "host")) return null;
  const host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
  // Only non-ASCII bytes and "%25" are escaped, so the escaped form is a loopback name
  // exactly when the unescaped one is, and is empty exactly when it is.
  return host;
}

/**
 * The redirect URI rule. Returns null for a valid URI, else why it is not: 1 to 512 bytes of
 * printable ASCII (0x21-0x7E, no backslash; write a non-ASCII host or path escaped), no '#',
 * starting with the lower-case `https://` or `http://`, parsing as Go's url.Parse parses it,
 * with no userinfo and a non-empty host, and http only when the hostname is exactly
 * `localhost`, `127.0.0.1` or `::1` (written `[::1]`). Nothing is normalized: the login
 * compares the string exactly. Matches did-directory's pkg/app ValidateRedirectURI.
 */
export function validateRedirectUri(uri: string): string | null {
  if (typeof uri !== "string") return "redirect URI must be a string";
  const bytes = new TextEncoder().encode(uri).length;
  if (bytes < 1 || bytes > MAX_REDIRECT_URI_BYTES) {
    return `redirect URI must be 1 to ${MAX_REDIRECT_URI_BYTES} bytes, got ${bytes}`;
  }
  if (!PRINTABLE.test(uri)) return "redirect URI must be printable ASCII with no space or backslash";
  if (uri.includes("#")) return "redirect URI must not contain a fragment";
  let plain: boolean;
  if (uri.startsWith("https://")) plain = false;
  else if (uri.startsWith("http://")) plain = true;
  else return "redirect URI must be an absolute https URL (or http on localhost, 127.0.0.1 or [::1])";
  // As url.Parse: the query goes first, then the authority runs to the first '/'.
  const hierarchical = uri.slice(uri.indexOf("//") + 2).split("?")[0]!;
  const slash = hierarchical.indexOf("/");
  const authority = slash < 0 ? hierarchical : hierarchical.slice(0, slash);
  const path = slash < 0 ? "" : hierarchical.slice(slash);
  if (/%(?![0-9A-Fa-f]{2})/.test(path)) return "redirect URI does not parse: invalid escape in the path";
  if (authority.includes("@")) return "redirect URI must not have userinfo";
  const host = goHostname(authority);
  if (host === null) return "redirect URI does not parse: invalid host or port";
  if (host === "") return "redirect URI must have a host";
  if (plain && !LOOPBACK.has(host)) return "redirect URI may use http only on localhost, 127.0.0.1 or [::1]";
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
