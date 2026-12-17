import { PolicyError } from "./errors.js";
import { ORG_HOST_SERVICE, ORG_HOST_SERVICE_TYPE } from "./org-policy.js";
import { assertPersonDid } from "./policy.js";
import type { UnsignedOperation } from "./types.js";

function repositoryHead(head: UnsignedOperation): string {
  const wallet = head.rotationKeys[0];
  if (wallet === undefined) throw new PolicyError("rotation_locked", "head has no rotation key");
  assertPersonDid(head, wallet, { repository: true });
  return wallet;
}

function nextOp(head: UnsignedOperation, prevCid: string, patch: Partial<UnsignedOperation>): UnsignedOperation {
  const wallet = repositoryHead(head);
  const op: UnsignedOperation = {
    type: "plc_operation",
    rotationKeys: [...head.rotationKeys],
    verificationMethods: { ...head.verificationMethods },
    alsoKnownAs: [...head.alsoKnownAs],
    services: { ...head.services },
    prev: prevCid,
    ...patch,
  };
  assertPersonDid(op, wallet, { repository: true });
  return op;
}

/**
 * Publish the person's `dimo_org_host` service. Throws `service_conflict` when the head already
 * names a different host; when it names this one, the result is the head with `prev` set.
 */
export function buildPersonOrgHostUpdate(head: UnsignedOperation, prevCid: string, hostUrl: string): UnsignedOperation {
  const current = Object.hasOwn(head.services, ORG_HOST_SERVICE) ? head.services[ORG_HOST_SERVICE] : undefined;
  if (current && current.endpoint !== hostUrl) {
    throw new PolicyError("service_conflict", `the DID already names a different ${ORG_HOST_SERVICE}`);
  }
  return nextOp(head, prevCid, {
    services: { ...head.services, [ORG_HOST_SERVICE]: { type: ORG_HOST_SERVICE_TYPE, endpoint: hostUrl } },
  });
}

/**
 * Publish the person's P-256 `#dimo_org` key. Throws `fragment_invalid` when `dimo_org` already
 * exists with a different key; when it has this one, the result is the head with `prev` set.
 */
export function buildPersonOrgKeyUpdate(
  head: UnsignedOperation,
  prevCid: string,
  dimoOrgKey: string
): UnsignedOperation {
  const current = Object.hasOwn(head.verificationMethods, "dimo_org") ? head.verificationMethods.dimo_org : undefined;
  if (current !== undefined && current !== dimoOrgKey) {
    throw new PolicyError("fragment_invalid", "dimo_org already exists with a different key");
  }
  return nextOp(head, prevCid, {
    verificationMethods: { ...head.verificationMethods, dimo_org: dimoOrgKey },
  });
}
