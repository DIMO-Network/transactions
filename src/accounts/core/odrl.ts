import { UsageError } from "../errors.js";
import { EncodingError } from "./errors.js";

/**
 * ODRL for the one shape of grant a person makes: one car, read abilities, a validity window, an
 * optional purpose, an optional client allowlist. Encodes exactly as did-directory's `odrl.Marshal`
 * does for a record with `redelegate: {mode: "none"}` and no basis, duties or exclusivity, and refuses
 * on decode anything this encoder cannot produce, so the SDK never writes a grant it could not read back.
 */

/**
 * The abilities a person can grant. `summary:read` is what a seller grants the buyer at a sale: a
 * summary of the car from the seller's eras, never its raw data (no trips, locations or time
 * series). The org host reads it as a historical ability, like the others; dq serves nothing
 * under it until its summary endpoint exists.
 */
export const READ_ABILITIES = [
  "telemetry:read",
  "location:precise",
  "location:approximate",
  "events:read",
  "documents:read",
  "raw:read",
  "summary:read",
] as const;
export type ReadAbility = (typeof READ_ABILITIES)[number];

/**
 * What a car's controller grants a relay: to send the car's data to the node in the car's document.
 * No read ability, and never one of READ_ABILITIES: only connectVehicle grants it.
 */
export const RELAY_ABILITY = "telemetry:write";

export type CarGrant = {
  from: string;
  to: string;
  vehicle: string;
  abilities: ReadAbility[];
  validFrom: Date;
  validTo?: Date;
  purpose?: string;
  clients?: string[];
  issuedAt: Date;
};

const CONTEXT_ODRL = "http://www.w3.org/ns/odrl.jsonld";
const CONTEXT_DIMO = "https://schema.dimo.zone/odrl/v1";
const PREFIX = "dimo:";

/** A controller's grant to a relay: RELAY_ABILITY over one car, open-ended, for it alone. */
export type RelayGrant = { from: string; to: string; vehicle: string; validFrom: Date; issuedAt: Date };

/** A grant of this file's one shape, whatever its abilities. */
type Grant<A extends string> = Omit<CarGrant, "abilities"> & { abilities: A[] };

const isReadAbility = (a: unknown): a is ReadAbility => (READ_ABILITIES as readonly unknown[]).includes(a);
const actionOf = (a: string): string => PREFIX + a.replace(":", ".");

/** Go's time.RFC3339Nano in UTC at millisecond precision: no fraction when 0, else trailing zeros trimmed. */
function formatTime(d: Date): string {
  return d.toISOString().replace(/\.(\d*?)0*Z$/, (_m, f: string) => (f ? `.${f}Z` : "Z"));
}

/**
 * `uri` is the policy's own address (`uid`). Omit it for a policy the org host will store: the host
 * refuses a `uid` that differs from where it writes the record and stamps the real one when empty,
 * so the output then has no `uid` key (Go's omitempty).
 */
export function encodeCarGrant(g: CarGrant, uri?: string): Record<string, unknown> {
  if (g.abilities.length === 0) throw new UsageError("abilities_empty", "a grant needs at least one ability");
  for (const a of g.abilities) {
    if (!isReadAbility(a))
      throw new UsageError("ability_not_grantable", `ability ${JSON.stringify(a)} cannot be granted`);
  }
  return encodeGrant(g, uri);
}

/** The body connectVehicle writes: RELAY_ABILITY and nothing else, from `validFrom` with no end. */
export function encodeRelayGrant(g: RelayGrant): Record<string, unknown> {
  return encodeGrant({
    from: g.from,
    to: g.to,
    vehicle: g.vehicle,
    abilities: [RELAY_ABILITY],
    validFrom: g.validFrom,
    issuedAt: g.issuedAt,
  });
}

function encodeGrant(g: Grant<string>, uri?: string): Record<string, unknown> {
  if (g.validTo && !(g.validTo.getTime() > g.validFrom.getTime())) {
    throw new UsageError("validity_invalid", "validTo must be after validFrom");
  }
  const constraint: Record<string, unknown>[] = [
    { leftOperand: "dateTime", operator: "gteq", rightOperand: formatTime(g.validFrom) },
  ];
  if (g.validTo) constraint.push({ leftOperand: "dateTime", operator: "lteq", rightOperand: formatTime(g.validTo) });
  if (g.purpose) constraint.push({ leftOperand: "purpose", operator: "eq", rightOperand: g.purpose });
  if (g.clients && g.clients.length > 0) {
    constraint.push({ leftOperand: "dimo:client", operator: "isAnyOf", rightOperand: [...g.clients] });
  }
  return {
    "@context": [CONTEXT_ODRL, CONTEXT_DIMO],
    "@type": "Agreement",
    ...(uri ? { uid: uri } : {}),
    profile: CONTEXT_DIMO,
    assigner: g.from,
    assignee: g.to,
    permission: [{ target: g.vehicle, "@type": "Asset", action: g.abilities.map(actionOf), constraint }],
    "dimo:redelegate": { mode: "none" },
    "dcterms:issued": formatTime(g.issuedAt),
  };
}

const unsupported = (why: string): never => {
  throw new EncodingError("odrl_unsupported", `unsupported ODRL policy: ${why}`);
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(o: Obj, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) unsupported(`${where} has the term ${JSON.stringify(k)}`);
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") return unsupported(`${what} must be a non-empty string`);
  return v;
}

const TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;

/** Parses a Go RFC 3339 UTC time; a fraction finer than a millisecond keeps its milliseconds. */
function parseTime(v: unknown, what: string): Date {
  const m = typeof v === "string" ? TIME.exec(v) : null;
  if (!m) return unsupported(`${what} is not an RFC 3339 UTC time`);
  const ms = ((m?.[2] ?? "") + "000").slice(0, 3);
  const d = new Date(`${m?.[1]}.${ms}Z`);
  if (Number.isNaN(d.getTime())) return unsupported(`${what} is not a valid time`);
  return d;
}

export function decodeCarGrant(odrl: unknown): CarGrant & { uri: string } {
  return decodeGrant(odrl, READ_ABILITIES);
}

/**
 * A stored grant as encodeRelayGrant writes it. Anything else, one with an end, a purpose or
 * clients included, is EncodingError `odrl_unsupported`.
 */
export function decodeRelayGrant(odrl: unknown): RelayGrant & { uri: string } {
  const g = decodeGrant(odrl, [RELAY_ABILITY]);
  if (g.validTo || g.purpose !== undefined || g.clients) unsupported("a relay's grant has no end, purpose or clients");
  return { from: g.from, to: g.to, vehicle: g.vehicle, validFrom: g.validFrom, issuedAt: g.issuedAt, uri: g.uri };
}

function decodeGrant<A extends string>(odrl: unknown, allowed: readonly A[]): Grant<A> & { uri: string } {
  const abilityOf = (action: unknown): A => {
    const ability = allowed.find((a) => actionOf(a) === action);
    return ability ?? unsupported(`action ${JSON.stringify(action)} is not one this SDK writes here`);
  };
  if (!isObj(odrl)) return unsupported("not an object");
  onlyKeys(
    odrl,
    ["@context", "@type", "uid", "profile", "assigner", "assignee", "permission", "dimo:redelegate", "dcterms:issued"],
    "the policy"
  );
  const ctx = odrl["@context"];
  if (!Array.isArray(ctx) || ctx.length !== 2 || ctx[0] !== CONTEXT_ODRL || ctx[1] !== CONTEXT_DIMO) {
    unsupported("@context is not the ODRL and DIMO contexts");
  }
  if (odrl["@type"] !== "Agreement") unsupported(`policy @type ${JSON.stringify(odrl["@type"])} is not "Agreement"`);
  if (odrl.profile !== CONTEXT_DIMO) unsupported("profile is not the DIMO profile");
  // Go omits dimo:redelegate when the mode is empty and reads that as "none", so absent and {mode: "none"} both mean no redelegation.
  if ("dimo:redelegate" in odrl) {
    const r = odrl["dimo:redelegate"];
    if (!isObj(r) || Object.keys(r).length !== 1 || r.mode !== "none") {
      unsupported("dimo:redelegate must be absent or {mode: none}");
    }
  }

  const perms = odrl.permission;
  if (!Array.isArray(perms) || perms.length !== 1 || !isObj(perms[0])) unsupported("expected exactly one permission");
  const perm = (perms as unknown[])[0] as Obj;
  onlyKeys(perm, ["target", "@type", "action", "constraint"], "the permission");
  if (perm["@type"] !== "Asset") unsupported("the target must be a single vehicle (@type Asset)");
  const vehicle = str(perm.target, "target");
  if (vehicle.startsWith(PREFIX) && !vehicle.startsWith("did:")) unsupported("the target is not a vehicle");
  if (!Array.isArray(perm.action) || perm.action.length === 0) unsupported("the permission has no action");
  const abilities = (perm.action as unknown[]).map(abilityOf);

  if (!Array.isArray(perm.constraint)) unsupported("the permission has no constraints");
  let validFrom: Date | undefined;
  let validTo: Date | undefined;
  let purpose: string | undefined;
  let clients: string[] | undefined;
  for (const c of perm.constraint as unknown[]) {
    if (!isObj(c)) return unsupported("a constraint is not an object");
    onlyKeys(c, ["leftOperand", "operator", "rightOperand"], "a constraint");
    const { leftOperand: left, operator: op, rightOperand: right } = c;
    if (left === "dateTime" && op === "gteq" && validFrom === undefined) validFrom = parseTime(right, "validity start");
    else if (left === "dateTime" && op === "lteq" && validTo === undefined) validTo = parseTime(right, "validity end");
    else if (left === "purpose" && op === "eq" && purpose === undefined) purpose = str(right, "purpose");
    else if (left === "dimo:client" && op === "isAnyOf" && clients === undefined) {
      if (!Array.isArray(right) || right.length === 0) return unsupported("dimo:client must be a non-empty list");
      clients = right.map((x) => str(x, "a client"));
    } else
      unsupported(
        `constraint ${JSON.stringify(left)} ${JSON.stringify(op)} is not one this SDK writes (or is repeated)`
      );
  }
  if (!validFrom) return unsupported("the grant has no validity start");
  if (validTo && validTo.getTime() <= validFrom.getTime()) unsupported("validity end is not after its start");

  const grant: Grant<A> & { uri: string } = {
    from: str(odrl.assigner, "assigner"),
    to: str(odrl.assignee, "assignee"),
    vehicle,
    abilities,
    validFrom,
    issuedAt: parseTime(odrl["dcterms:issued"], "dcterms:issued"),
    uri: str(odrl.uid, "uid"),
  };
  if (validTo) grant.validTo = validTo;
  if (purpose) grant.purpose = purpose;
  if (clients) grant.clients = clients;
  return grant;
}
