import {
  assertPersonDid,
  buildPersonOrgHostUpdate,
  buildPersonOrgKeyUpdate,
  encodeSigningPayload,
  type Operation,
  PolicyError,
  type UnsignedOperation,
} from "../core/index.js";
import { HeadMovedError } from "../errors.js";
import type { CarsContext } from "./index.js";

const MAX_ATTEMPTS = 3;

/** The head's unsigned fields, with `prev` set to its cid: what a builder returns when nothing changes. */
function unchanged(head: Operation, cid: string): UnsignedOperation {
  const { sig, ...rest } = head;
  void sig;
  return { ...rest, prev: cid };
}

/** Byte equality of the two signing payloads. No Node globals: apps run this in browsers. */
const same = (a: UnsignedOperation, b: UnsignedOperation): boolean => {
  const x = encodeSigningPayload(a);
  const y = encodeSigningPayload(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/**
 * Reads the head, builds the next operation, and signs and submits it only when it differs from the
 * head. A head that already has the change is done: nothing is submitted. Retries on HeadMovedError.
 */
async function update(
  ctx: CarsContext,
  build: (head: UnsignedOperation, prevCid: string) => UnsignedOperation
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const { cid, op: head } = await ctx.directory.head(ctx.person);
    if (!head.rotationKeys.includes(ctx.wallet.didKey)) {
      throw new PolicyError("rotation_locked", "wallet is not a rotation key of this DID");
    }
    const { sig, ...unsigned } = head;
    void sig;
    assertPersonDid(unsigned, ctx.wallet.didKey, { repository: true });
    const next = build(unsigned, cid);
    if (same(next, unchanged(head, cid))) return;
    const signed: Operation = { ...next, sig: await ctx.wallet.sign(encodeSigningPayload(next)) };
    try {
      await ctx.directory.submit(ctx.person, signed);
      return;
    } catch (err) {
      if (err instanceof HeadMovedError && attempt < MAX_ATTEMPTS) continue;
      throw err;
    }
  }
}

/**
 * Opens the person's repository on the org host (design 4.1): publish `dimo_org_host`, register
 * (a 409 reads the key), publish `#dimo_org`. Each step reads the DID head first and skips what is
 * already done, so a run that stopped anywhere can run again; a no-op update is never submitted.
 * A head naming another host is PolicyError `service_conflict`, before anything is written.
 */
export async function openRepository(ctx: CarsContext): Promise<{ dimoOrgKey: string }> {
  await update(ctx, (head, cid) => buildPersonOrgHostUpdate(head, cid, ctx.orgHostUrl));

  const { op: head } = await ctx.directory.head(ctx.person);
  const published = Object.hasOwn(head.verificationMethods, "dimo_org") ? head.verificationMethods.dimo_org : undefined;
  if (published !== undefined) return { dimoOrgKey: published };

  const { key } = await ctx.orgHost.register(ctx.person);
  await update(ctx, (h, cid) => buildPersonOrgKeyUpdate(h, cid, key));
  return { dimoOrgKey: key };
}
