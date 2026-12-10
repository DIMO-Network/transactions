import { describe, expect, it } from "vitest";

import { CAR_CUSTODY_WALLET as ACCOUNTS_CONSTANT } from "../../../src/accounts/signers/turnkey-custody.js";
import { CAR_CUSTODY_WALLET, personWallet } from "../../../src/personWallet.js";

describe("personWallet", () => {
  it("names the same wallet as the accounts custody module", () => {
    expect(CAR_CUSTODY_WALLET).toBe(ACCOUNTS_CONSTANT);
  });
  it("skips the car-custody wallet wherever it is listed", () => {
    const own = { walletId: "p", walletName: "Default Wallet" };
    const custody = { walletId: "c", walletName: CAR_CUSTODY_WALLET };
    expect(personWallet([custody, own])).toBe(own);
    expect(personWallet([own, custody])).toBe(own);
  });
  it("throws when only custody wallets exist", () => {
    expect(() => personWallet([{ walletId: "c", walletName: CAR_CUSTODY_WALLET }])).toThrow(/personal wallet/);
    expect(() => personWallet([])).toThrow(/personal wallet/);
  });
});
