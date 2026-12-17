import type { TurnkeyClient } from "@turnkey/http";

const PAGE = 100;
export type WalletAccount = Awaited<ReturnType<TurnkeyClient["getWalletAccounts"]>>["accounts"][number];

/**
 * Every wallet account of the sub-organization (or of one wallet, with `walletId`). Turnkey pages
 * the list (10 by default), so it is read 100 at a time, each page after the last account's id,
 * until a page comes back short.
 */
export async function listWalletAccounts(
  client: TurnkeyClient,
  organizationId: string,
  walletId?: string
): Promise<WalletAccount[]> {
  const all: WalletAccount[] = [];
  let after: string | undefined;
  for (;;) {
    const { accounts } = await client.getWalletAccounts({
      organizationId,
      ...(walletId ? { walletId } : {}),
      paginationOptions: { limit: String(PAGE), ...(after ? { after } : {}) },
    });
    all.push(...accounts);
    const last = accounts[accounts.length - 1];
    if (accounts.length < PAGE || !last || last.walletAccountId === after) break;
    after = last.walletAccountId;
  }
  return all;
}
