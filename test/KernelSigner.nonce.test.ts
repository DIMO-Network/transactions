import { signerToEcdsaValidator } from "@zerodev/ecdsa-validator";
import { createKernelAccount } from "@zerodev/sdk";
import { getEntryPoint, KERNEL_V3_1 } from "@zerodev/sdk/constants";
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, type Hex, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { entryPoint07Address } from "viem/account-abstraction";
import { polygonAmoy } from "viem/chains";
import { describe, expect, it, vi } from "vitest";

import { KernelSigner } from "../src/KernelSigner.js";

// The repo root compiles below ES2020, so no bigint literals here.
const SHIFT = BigInt(64);
const LANE = BigInt(0xffff);
const SEQ = (BigInt(1) << SHIFT) - BigInt(1);

const getNonceAbi = parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]);

/**
 * A real ZeroDev kernel account (ECDSA sudo validator, Kernel v3.1, EntryPoint 0.7) over an
 * RPC that answers EntryPoint.getNonce with sequence `seq` for whatever key is asked.
 */
async function kernelAccount(seq: () => bigint) {
  const keys: bigint[] = [];
  const client = createPublicClient({
    chain: polygonAmoy,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method === "eth_chainId") return "0x13882";
        if (method === "eth_call") {
          const [{ to, data }] = params as [{ to: Hex; data: Hex }];
          if (to.toLowerCase() === entryPoint07Address.toLowerCase()) {
            const { args } = decodeFunctionData({ abi: getNonceAbi, data });
            const key = args[1];
            keys.push(key);
            return encodeAbiParameters([{ type: "uint256" }], [(key << SHIFT) | seq()]);
          }
        }
        if (method === "eth_getCode") return "0x";
        throw new Error(`unexpected RPC ${method}`);
      },
    }),
  });
  const entryPoint = getEntryPoint("0.7");
  const signer = privateKeyToAccount(`0x${"42".repeat(32)}`);
  const sudo = await signerToEcdsaValidator(client, { signer, entryPoint, kernelVersion: KERNEL_V3_1 });
  const account = await createKernelAccount(client, {
    plugins: { sudo },
    entryPoint,
    kernelVersion: KERNEL_V3_1,
    index: BigInt(0),
    // A fixed address, so building the account asks the RPC nothing but nonces.
    address: "0x00000000000000000000000000000000000c0de1",
  });
  return { account, keys };
}

describe("KernelSigner._sendUserOperation nonce", () => {
  it("every op of one session uses the same nonce key, lane 0, whatever viem hands out", async () => {
    let n = BigInt(0);
    const { account, keys } = await kernelAccount(() => n);
    const sendUserOperation = vi.fn(async (_args: { callData: Hex; nonce: bigint }) => {
      n += BigInt(1); // the op landed: the sequence of that key moves on
      return `0x${"ab".repeat(32)}` as Hex;
    });
    const client = { account, sendUserOperation } as unknown as Parameters<KernelSigner["_sendUserOperation"]>[0];

    for (let i = 0; i < 3; i++) {
      await KernelSigner.prototype._sendUserOperation.call(undefined, client, "0x");
    }

    const nonces = sendUserOperation.mock.calls.map(([args]) => args.nonce);
    expect(nonces.map((x) => x >> SHIFT)).toEqual([keys[0], keys[0], keys[0]]);
    expect(keys[0]! & LANE).toBe(BigInt(0));
    expect(nonces.map((x) => x & SEQ)).toEqual([0, 1, 2].map(BigInt));
  });
});
