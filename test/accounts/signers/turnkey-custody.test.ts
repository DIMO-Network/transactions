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
function account(priv: Uint8Array, walletAccountId: string, path: string): Acct {
  const dk = didKeyFromCompressed("secp256k1", secp256k1.getPublicKey(priv, true));
  return {
    walletAccountId,
    address: ethAddressFromDidKey(dk),
    publicKey: bytesToHex(secp256k1.getPublicKey(priv, false)),
    path,
    addressFormat: KIND,
  };
}
async function withAddress(i: number): Promise<Acct> {
  const priv = new Uint8Array(32);
  priv[31] = i + 1;
  return account(priv, `acct-${i}`, `m/44'/60'/1'/0/${i}`);
}

/** The person's own wallet (made at sign-up), listed first: its account sits on m/44'/60'/0'/0/0, which no car key uses. */
const PERSONAL_WALLET = { walletId: "personal", walletName: "Default Wallet" };
const PERSONAL = account(new Uint8Array(32).fill(0x42), "personal-0", "m/44'/60'/0'/0/0");

/** A Turnkey mock whose accounts are keyed by walletId. It always holds the person's own wallet. */
function mock(initial: { wallets: { walletId: string; walletName: string }[]; accounts: Record<string, Acct[]> }) {
  const state = {
    wallets: [PERSONAL_WALLET, ...initial.wallets],
    accounts: { [PERSONAL_WALLET.walletId]: [PERSONAL], ...initial.accounts } as Record<string, Acct[]>,
  };
  const createWallet = vi.fn(async (input: { parameters: { walletName: string } }) => {
    const first = await withAddress(0);
    state.wallets.push({ walletId: "w1", walletName: input.parameters.walletName });
    state.accounts.w1 = [first];
    return {
      activity: {
        id: "a",
        status: "ACTIVITY_STATUS_COMPLETED",
        result: { createWalletResult: { walletId: "w1", addresses: [first.address] } },
      },
    };
  });
  const createWalletAccounts = vi.fn(
    async (input: { parameters: { walletId: string; accounts: { path: string }[] } }) => {
      const i = Number(/(\d+)$/.exec(input.parameters.accounts[0]!.path)![1]);
      const a = await withAddress(i);
      (state.accounts[input.parameters.walletId] ??= []).push(a);
      return {
        activity: {
          id: "a",
          status: "ACTIVITY_STATUS_COMPLETED",
          result: { createWalletAccountsResult: { addresses: [a.address] } },
        },
      };
    }
  );
  const getWalletAccounts = vi.fn(
    async (input: { walletId: string; paginationOptions?: { limit?: string; after?: string } }) => {
      const list = state.accounts[input.walletId] ?? [];
      const limit = Number(input.paginationOptions?.limit ?? 10);
      const after = input.paginationOptions?.after;
      const start = after ? list.findIndex((a) => a.walletAccountId === after) + 1 : 0;
      return { accounts: list.slice(start, start + limit) };
    }
  );
  const client = {
    getWallets: vi.fn(async () => ({ wallets: state.wallets })),
    getWalletAccounts,
    createWallet,
    createWalletAccounts,
  };
  return { client: client as unknown as TurnkeyClient, createWallet, createWalletAccounts, getWalletAccounts, state };
}

const addressOf = (k: { didKey: string }): string => ethAddressFromDidKey(k.didKey).toLowerCase();

describe("TurnkeyCarCustody", () => {
  it("makes the wallet once, then the next index", async () => {
    const m = mock({ wallets: [], accounts: {} });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    expect(await custody.keys()).toEqual([]);
    expect(m.getWalletAccounts).not.toHaveBeenCalled(); // the person's own wallet is never read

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
        path: "m/44'/60'/1'/0/0",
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
    expect(arg1.parameters.accounts[0]).toMatchObject({ path: "m/44'/60'/1'/0/1", curve: "CURVE_SECP256K1" });

    expect(k0.didKey).not.toBe(k1.didKey);
    expect((await custody.keys()).map((k) => k.didKey)).toEqual([k0.didKey, k1.didKey]);
    expect(m.getWalletAccounts.mock.calls.every(([input]) => input.walletId === "w1")).toBe(true);
  });

  it("orders keys by path index and ignores other accounts", async () => {
    const [a0, a1, a2] = await Promise.all([withAddress(0), withAddress(1), withAddress(2)]);
    const other = { ...(await withAddress(3)), path: "m/44'/60'/1'/0/3", addressFormat: "ADDRESS_FORMAT_COMPRESSED" };
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: { w1: [a2, other, a0, a1] } });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    const keys = await custody.keys();
    expect(keys.map((k) => ethAddressFromDidKey(k.didKey).toLowerCase())).toEqual(
      [a0, a1, a2].map((a) => a.address.toLowerCase())
    );
    await custody.createKey();
    expect((m.createWalletAccounts.mock.calls[0] as unknown[])[0]).toMatchObject({
      parameters: { accounts: [{ path: "m/44'/60'/1'/0/3" }] },
    });
  });

  it("pages past 10 accounts: keys() returns all 205 in order and createKey makes index 205", async () => {
    const accounts = await Promise.all(Array.from({ length: 205 }, (_, i) => withAddress(i)));
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: { w1: [...accounts] } });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    const keys = await custody.keys();
    expect(keys.map((k) => ethAddressFromDidKey(k.didKey).toLowerCase())).toEqual(
      accounts.map((a) => a.address.toLowerCase())
    );
    const calls = m.getWalletAccounts.mock.calls;
    expect(calls[0]![0]).toMatchObject({ paginationOptions: { limit: "100" } });
    expect(calls[1]![0]).toMatchObject({ paginationOptions: { limit: "100", after: "acct-99" } });

    await custody.createKey();
    expect((m.createWalletAccounts.mock.calls.at(-1) as unknown[])[0]).toMatchObject({
      parameters: { accounts: [{ path: "m/44'/60'/1'/0/205" }] },
    });
  });

  it("reads only the car-custody wallet: the person's own m/44'/60'/0'/0/0 is never a car key", async () => {
    const a0 = await withAddress(0);
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: { w1: [a0] } });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    expect((await custody.keys()).map(addressOf)).toEqual([a0.address.toLowerCase()]);
    const k1 = await custody.createKey();
    expect(addressOf(k1)).not.toBe(PERSONAL.address.toLowerCase());
    const all = (await custody.keys()).map(addressOf);
    expect(all).toHaveLength(2);
    expect(all).not.toContain(PERSONAL.address.toLowerCase());
    expect(m.getWalletAccounts).toHaveBeenCalled();
    for (const [input] of m.getWalletAccounts.mock.calls) {
      expect(input).toMatchObject({ organizationId: "sub", walletId: "w1" });
    }
  });

  it("two concurrent createKey calls take consecutive indexes", async () => {
    const a0 = await withAddress(0);
    const m = mock({ wallets: [{ walletId: "w1", walletName: "car-custody" }], accounts: { w1: [a0] } });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    await Promise.all([custody.createKey(), custody.createKey()]);
    const paths = m.createWalletAccounts.mock.calls.map(
      (c) => ((c as unknown[])[0] as { parameters: { accounts: { path: string }[] } }).parameters.accounts[0]!.path
    );
    expect(paths).toEqual(["m/44'/60'/1'/0/1", "m/44'/60'/1'/0/2"]);
  });

  it("two wallets named car-custody is wallet_ambiguous", async () => {
    const m = mock({
      wallets: [
        { walletId: "a", walletName: "car-custody" },
        { walletId: "b", walletName: "car-custody" },
      ],
      accounts: {},
    });
    const custody = new TurnkeyCarCustody({ client: m.client, organizationId: "sub" });
    await expect(custody.keys()).rejects.toMatchObject({ code: "wallet_ambiguous" });
  });

  it("signs in sha256-text mode", async () => {
    const m = mock({ wallets: [], accounts: {} });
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
