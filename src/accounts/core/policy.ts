import { isChecksumAddress } from "./address.js";
import { decodeDidKey } from "./didkey.js";
import { PolicyError } from "./errors.js";
import { isAllowedOrgHostUrl, ORG_HOST_SERVICE, ORG_HOST_SERVICE_TYPE } from "./org-policy.js";
import type { UnsignedOperation } from "./types.js";

const FRAGMENT = /^[A-Za-z0-9_.-]{1,64}$/;
/** True for a syntactically valid verification-method fragment (without the leading #). */
export const isValidFragment = (fragment: string): boolean => FRAGMENT.test(fragment);
// did:ethr:<chainId>:<EIP-55 address> (spec §5); the checksum is checked separately.
const ALIAS = /^did:ethr:\d{1,10}:(0x[0-9a-fA-F]{40})$/;

/**
 * The person-DID policy. Strict by default: no services and `dimo_org` reserved (accounts' signup
 * check depends on this). With `{ repository: true }` the person may have opened their own
 * repository: an empty `services` or exactly one `dimo_org_host` (type DimoOrgHost, allowed
 * endpoint), and a P-256 `dimo_org` key.
 */
export function assertPersonDid(op: UnsignedOperation, walletKey: string, opts?: { repository?: boolean }): void {
  const repository = opts?.repository === true;
  if (op.rotationKeys.length !== 1 || op.rotationKeys[0] !== walletKey) {
    throw new PolicyError("rotation_locked", "rotationKeys must be exactly the wallet key");
  }
  if (op.verificationMethods.wallet !== walletKey) {
    throw new PolicyError("wallet_required", "verificationMethods.wallet must be the wallet key");
  }
  for (const [fragment, key] of Object.entries(op.verificationMethods)) {
    if (fragment === "dimo_org" && !repository) throw new PolicyError("fragment_reserved", "dimo_org is reserved");
    if (!FRAGMENT.test(fragment)) throw new PolicyError("fragment_invalid", `invalid fragment: ${fragment}`);
    let curve;
    try {
      curve = decodeDidKey(key).curve;
    } catch {
      throw new PolicyError("key_invalid", `invalid did:key for fragment ${fragment}`);
    }
    if (fragment === "dimo_org" && curve !== "p256") {
      throw new PolicyError("fragment_not_allowed", "#dimo_org must be a P-256 did:key");
    }
  }
  for (const alias of op.alsoKnownAs) {
    const m = ALIAS.exec(alias);
    if (!m) throw new PolicyError("alias_invalid", `invalid alias: ${alias}`);
    if (!isChecksumAddress(m[1]!)) {
      throw new PolicyError("alias_invalid", `alias address is not EIP-55 checksummed: ${alias}`);
    }
  }
  const services = Object.entries(op.services);
  if (!repository) {
    if (services.length > 0) throw new PolicyError("services_not_allowed", "services must be empty");
    return;
  }
  for (const [name, svc] of services) {
    if (name !== ORG_HOST_SERVICE) {
      throw new PolicyError("services_not_allowed", `service not allowed on a person DID: ${name}`);
    }
    if (svc.type !== ORG_HOST_SERVICE_TYPE || typeof svc.endpoint !== "string" || !isAllowedOrgHostUrl(svc.endpoint)) {
      throw new PolicyError(
        "service_invalid",
        `${ORG_HOST_SERVICE} must be type ${ORG_HOST_SERVICE_TYPE} with an allowed endpoint`
      );
    }
  }
}
