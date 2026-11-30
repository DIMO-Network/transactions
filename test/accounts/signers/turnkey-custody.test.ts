import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { TurnkeyClient } from "@turnkey/http";
import { describe, expect, it, vi } from "vitest";

import { didKeyFromCompressed, ethAddressFromDidKey } from "../../../src/accounts/core/index.js";
import { TurnkeyCarCustody } from "../../../src/accounts/signers/turnkey-custody.js";

type Acct = {
  walletAccountId: string;
  address: string;
  publicKey: string;
  path: string;
  addressFormat: string;
};
const KIND = "ADDRESS_FORMAT_ETHEREUM";
async function withAddress(i: number): Promise<Acct> {
  const priv = new Uint8Array(32);
  priv[31] = i + 1;
  const dk = didKeyFromCompressed("secp256k1", secp256k1.getPublicKey(priv, true));
  return {
    walletAccountId: `acct-${i}`,
    address: ethAddressFromDidKey(dk),
    publicKey: bytesToHex(secp256k1.getPublicKey(priv, false)),
    path: `m/44'/60'/0'/0/${i}`,
    addressFormat: KIND,
  };
}

function mock(initial: { wallets: { walletId: string; walletName: string }[]; accounts: Acct[] }) {
  const state = { ...initial };
  const createWallet = vi.fn(async (input: { parameters: { walletName: string } }) => {
    const first = await withAddress(0);
    state.wallets.push({ walletId: "w1", walletName: input.parameters.walletName });
    state.accounts.push(first);
    return {
      activity: {
        id: "a",
        status: "ACTIVITY_STATUS_COMPLETED",
        result: { createWalletResult: { walletId: "w1", addresses: [first.address] } },
      },
    };
  });
  const createWalletAccounts = vi.fn(async (input: { parameters: { accounts: { path: string }[] } }) => {
    const i = Number(/(\d+)$/.exec(input.parameters.accounts[0]!.path)![1]);
    const a = await withAddress(i);
    state.accounts.push(a);
    return {
      activity: {
        id: "a",
        status: "ACTIVITY_STATUS_COMPLETED",
        result: { createWalletAccountsResult: { addresses: [a.address] } },
      },
    };
  });
  const client = {
    getWallets: vi.fn(async () => ({ wallets: state.wallets })),
    getWalletAccounts: vi.fn(async (input: { paginationOptions?: { limit?: string; after?: string } }) => {
      const limit = Number(input.paginationOptions?.limit ?? 10);
      const after = input.paginationOptions?.after;
      const start = after ? state.accounts.findIndex((a) => a.walletAccountId === after) + 1 : 0;
      return { accounts: state.accounts.slice(start, start + limit) };
    }),
    createWallet,
    createWalletAccounts,
  };
  return { client: client as unknown as TurnkeyClient, createWallet, createWalletAccounts, state };
}

describe("TurnkeyCarCustody", () => {
  it("makes the wallet once, then the next index", async () => {
    const m = mock({ wallets: [{ walletId: "other", walletName: "x" }], accounts: [] });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    expect(await custody.keys()).toEqual([]);

    const k0 = await custody.createKey();
    expect(m.createWallet).toHaveBeenCalledTimes(1);
    const arg = (m.createWallet.mock.calls[0] as unknown[])[0] as {
      type: string;
      organizationId: string;
      parameters: { walletName: string; accounts: Record<string, string>[] };
    };
    expect(arg.type).toBe("ACTIVITY_TYPE_CREATE_WALLET");
    expect(arg.organizationId).toBe("sub");
    expect(arg.parameters.walletName).toBe("car-custody");
    expect(arg.parameters.accounts).toEqual([
      {
        curve: "CURVE_SECP256K1",
        pathFormat: "PATH_FORMAT_BIP32",
        path: "m/44'/60'/0'/0/0",
        addressFormat: "ADDRESS_FORMAT_ETHEREUM",
      },
    ]);
    expect(m.createWalletAccounts).not.toHaveBeenCalled();

    const k1 = await custody.createKey();
    expect(m.createWallet).toHaveBeenCalledTimes(1);
    const arg1 = (m.createWalletAccounts.mock.calls[0] as unknown[])[0] as {
      type: string;
      parameters: { walletId: string; accounts: Record<string, string>[] };
    };
    expect(arg1.type).toBe("ACTIVITY_TYPE_CREATE_WALLET_ACCOUNTS");
    expect(arg1.parameters.walletId).toBe("w1");
    expect(arg1.parameters.accounts[0]).toMatchObject({ path: "m/44'/60'/0'/0/1", curve: "CURVE_SECP256K1" });

    expect(k0.didKey).not.toBe(k1.didKey);
    expect((await custody.keys()).map((k) => k.didKey)).toEqual([k0.didKey, k1.didKey]);
  });

  it("orders keys by path index and ignores other accounts", async () => {
    const [a0, a1, a2] = await Promise.all([withAddress(0), withAddress(1), withAddress(2)]);
    const other = { ...(await withAddress(3)), path: "m/44'/60'/0'/0/3", addressFormat: "ADDRESS_FORMAT_COMPRESSED" };
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: [a2, other, a0, a1] });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    const keys = await custody.keys();
    expect(keys.map((k) => ethAddressFromDidKey(k.didKey).toLowerCase())).toEqual(
      [a0, a1, a2].map((a) => a.address.toLowerCase())
    );
    await custody.createKey();
    expect((m.createWalletAccounts.mock.calls[0] as unknown[])[0]).toMatchObject({
      parameters: { accounts: [{ path: "m/44'/60'/0'/0/3" }] },
    });
  });

  it("pages past 10 accounts: keys() returns all 205 in order and createKey makes index 205", async () => {
    const accounts = await Promise.all(Array.from({ length: 205 }, (_, i) => withAddress(i)));
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: [...accounts] });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    const keys = await custody.keys();
    expect(keys.map((k) => ethAddressFromDidKey(k.didKey).toLowerCase())).toEqual(
      accounts.map((a) => a.address.toLowerCase())
    );
    const calls = (m.client.getWalletAccounts as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![0]).toMatchObject({ paginationOptions: { limit: "100" } });
    expect(calls[1]![0]).toMatchObject({ paginationOptions: { limit: "100", after: "acct-99" } });

    await custody.createKey();
    expect((m.createWalletAccounts.mock.calls.at(-1) as unknown[])[0]).toMatchObject({
      parameters: { accounts: [{ path: "m/44'/60'/0'/0/205" }] },
    });
  });

  it("two concurrent createKey calls take consecutive indexes", async () => {
    const a0 = await withAddress(0);
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: [a0] });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    await Promise.all([custody.createKey(), custody.createKey()]);
    const paths = m.createWalletAccounts.mock.calls.map(
      (c) => ((c as unknown[])[0] as { parameters: { accounts: { path: string }[] } }).parameters.accounts[0]!.path
    );
    expect(paths).toEqual(["m/44'/60'/0'/0/1", "m/44'/60'/0'/0/2"]);
  });

  it("two wallets named car-custody is wallet_ambiguous", async () => {
    const m = mock({
      wallets: [
        { walletId: "a", walletName: "car-custody" },
        { walletId: "b", walletName: "car-custody" },
      ],
      accounts: [],
    });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    await expect(custody.keys()).rejects.toMatchObject({ code: "wallet_ambiguous" });
  });

  it("signs in sha256-text mode", async () => {
    const m = mock({ wallets: [], accounts: [] });
    const signRawPayload = vi.fn(async () => {
      throw new Error("stop");
    });
    (m.client as unknown as { signRawPayload: unknown }).signRawPayload = signRawPayload;
    const key = await new TurnkeyCarCustody({ client: m.client, organizationId: "sub" }).createKey();
    await expect(key.sign(new TextEncoder().encode("{}"))).rejects.toThrow();
    expect((signRawPayload.mock.calls[0] as unknown[])[0]).toMatchObject({
      parameters: { encoding: "PAYLOAD_ENCODING_TEXT_UTF8", hashFunction: "HASH_FUNCTION_SHA256" },
    });
  });
});
