/** Name of the Turnkey wallet holding car custody keys; the accounts module has the same constant (a test pins them equal). */
export const CAR_CUSTODY_WALLET = "car-custody";

/** The person's own wallet: the first one that is not the car-custody wallet (Turnkey orders `list_wallets` by nothing). */
export function personWallet<W extends { walletName: string }>(wallets: W[]): W {
  const w = wallets.find((x) => x.walletName !== CAR_CUSTODY_WALLET);
  if (!w) throw new Error("no personal wallet in the sub-organization");
  return w;
}
