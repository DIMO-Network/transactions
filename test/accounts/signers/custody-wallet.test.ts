import { describe, expect, it } from "vitest";

import { personWallet } from "../../../src/accounts/signers/custody-wallet.js";

describe("personWallet", () => {
  it("skips the car-custody wallet wherever it is listed", () => {
    const own = { walletId: "p", walletName: "Default Wallet" };
    const custody = { walletId: "c", walletName: "car-custody" };
    expect(personWallet([custody, own])).toBe(own);
    expect(personWallet([own, custody])).toBe(own);
  });
  it("throws when only custody wallets exist", () => {
    expect(() => personWallet([{ walletId: "c", walletName: "car-custody" }])).toThrow(/personal wallet/);
    expect(() => personWallet([])).toThrow(/personal wallet/);
  });
});
