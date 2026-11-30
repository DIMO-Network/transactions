import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { createActivityPoller, type TurnkeyClient } from "@turnkey/http";

import { didKeyFromCompressed, ethAddressFromDidKey } from "../core/index.js";
import { TurnkeyError } from "../errors.js";
import { CAR_CUSTODY_WALLET } from "./custody-wallet.js";
import { TurnkeyWalletSigner } from "./turnkey.js";
import type { Signer } from "./types.js";

/** The keys that custody cars: one secp256k1 key per car, each signing only that car's DID operations. */
export interface CarCustody {
  /** Makes a new custody key. */
  createKey(): Promise<Signer>;
  /** Every custody key, oldest first. */
  keys(): Promise<Signer[]>;
}

export { CAR_CUSTODY_WALLET };

const PAGE = 100;
type WalletAccount = Awaited<ReturnType<TurnkeyClient["getWalletAccounts"]>>["accounts"][number];
const PATH = /^m\/44'\/60'\/1'\/0\/(\d+)$/;
const pathAt = (i: number): string => `m/44'/60'/1'/0/${i}`;
const accountParams = (i: number) =>
  ({
    curve: "CURVE_SECP256K1",
    pathFormat: "PATH_FORMAT_BIP32",
    path: pathAt(i),
    addressFormat: "ADDRESS_FORMAT_ETHEREUM",
  }) as const;

/**
 * Car custody in the owner's Turnkey sub-organization: the HD wallet named `car-custody`
 * (created with its first key), one Ethereum account per car at the next free index of
 * `m/44'/60'/1'/0/<i>`. `client` must be stamped by the owner's own session, as person sign-in is,
 * so signing shows no extra prompt. Signers sign in `sha256-text` mode.
 *
 * `createKey` calls from one instance run one after another; two instances (or two devices)
 * creating at the same moment can race for an index, and Turnkey refuses the second.
 */
export class TurnkeyCarCustody implements CarCustody {
  private readonly client: TurnkeyClient;
  private readonly organizationId: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: { client: TurnkeyClient; organizationId: string }) {
    this.client = opts.client;
    this.organizationId = opts.organizationId;
  }

  createKey(): Promise<Signer> {
    const run = this.queue.then(() => this.create());
    this.queue = run.catch(() => undefined);
    return run;
  }

  async keys(): Promise<Signer[]> {
    const walletId = await this.walletId();
    if (walletId === undefined) return [];
    const accounts = await this.accounts(walletId);
    return accounts.map((a) => this.signer(a));
  }

  private async create(): Promise<Signer> {
    const walletId = await this.walletId();
    if (walletId === undefined) {
      const poller = createActivityPoller({ client: this.client, requestFn: this.client.createWallet });
      const activity = await poller({
        type: "ACTIVITY_TYPE_CREATE_WALLET",
        timestampMs: String(Date.now()),
        organizationId: this.organizationId,
        parameters: { walletName: CAR_CUSTODY_WALLET, accounts: [accountParams(0)] },
      });
      const res = activity.result.createWalletResult;
      const address = res?.addresses[0];
      if (!res?.walletId || !address) throw new TurnkeyError("wallet_missing", "Turnkey created no car-custody wallet");
      return this.signerAt(res.walletId, address);
    }
    const accounts = await this.accounts(walletId);
    const next = accounts.length === 0 ? 0 : indexOf(accounts[accounts.length - 1]!.path) + 1;
    const poller = createActivityPoller({ client: this.client, requestFn: this.client.createWalletAccounts });
    const activity = await poller({
      type: "ACTIVITY_TYPE_CREATE_WALLET_ACCOUNTS",
      timestampMs: String(Date.now()),
      organizationId: this.organizationId,
      parameters: { walletId, accounts: [accountParams(next)] },
    });
    const address = activity.result.createWalletAccountsResult?.addresses[0];
    if (!address) throw new TurnkeyError("wallet_missing", "Turnkey created no custody account");
    return this.signerAt(walletId, address);
  }

  /** The `car-custody` wallet's id; undefined when there is none yet. */
  private async walletId(): Promise<string | undefined> {
    const { wallets } = await this.client.getWallets({ organizationId: this.organizationId });
    const named = wallets.filter((w) => w.walletName === CAR_CUSTODY_WALLET);
    if (named.length > 1) throw new TurnkeyError("wallet_ambiguous", "more than one wallet is named car-custody");
    return named[0]?.walletId;
  }

  /**
   * The wallet's Ethereum accounts on the custody path, ordered by path index. Turnkey pages the
   * list (10 by default), so it is read 100 at a time, each page after the last account's id,
   * until a page comes back short.
   */
  private async accounts(walletId: string) {
    const all: WalletAccount[] = [];
    let after: string | undefined;
    for (;;) {
      const { accounts } = await this.client.getWalletAccounts({
        organizationId: this.organizationId,
        walletId,
        paginationOptions: { limit: String(PAGE), ...(after ? { after } : {}) },
      });
      all.push(...accounts);
      const last = accounts[accounts.length - 1];
      if (accounts.length < PAGE || !last || last.walletAccountId === after) break;
      after = last.walletAccountId;
    }
    return all
      .filter((a) => a.addressFormat === "ADDRESS_FORMAT_ETHEREUM" && PATH.test(a.path))
      .sort((a, b) => indexOf(a.path) - indexOf(b.path));
  }

  /** The signer for a freshly created account, found in the wallet's list by its address. */
  private async signerAt(walletId: string, address: string): Promise<Signer> {
    const found = (await this.accounts(walletId)).find((a) => a.address.toLowerCase() === address.toLowerCase());
    if (!found) throw new TurnkeyError("wallet_missing", `Turnkey does not list the new account ${address}`);
    return this.signer(found);
  }

  /** The signer for a listed account; the did:key comes from its public key, with no further call. */
  private signer(account: WalletAccount): Signer {
    const walletAddress = account.address as `0x${string}`;
    const didKey = didKeyOf(account);
    return new TurnkeyWalletSigner({
      client: this.client,
      organizationId: this.organizationId,
      walletAddress,
      didKey,
      mode: "sha256-text",
    });
  }
}

function didKeyOf(a: WalletAccount): string {
  if (!a.publicKey) throw new TurnkeyError("public_key_missing", `account ${a.address} has no public key`);
  const didKey = didKeyFromCompressed(
    "secp256k1",
    secp256k1.Point.fromBytes(hexToBytes(a.publicKey.replace(/^0x/i, ""))).toBytes(true)
  );
  if (ethAddressFromDidKey(didKey).toLowerCase() !== a.address.toLowerCase()) {
    throw new TurnkeyError("public_key_mismatch", `public key does not match account address ${a.address}`);
  }
  return didKey;
}

const indexOf = (path: string): number => Number(PATH.exec(path)![1]);
