import { describe, expect, it, vi } from "vitest";

const turnkey = vi.hoisted(() => ({
  getWallets: vi.fn(),
  getWalletAccounts: vi.fn(),
}));

vi.mock("@turnkey/http", () => ({
  TurnkeyClient: class {
    getWallets = turnkey.getWallets;
    getWalletAccounts = turnkey.getWalletAccounts;
  },
}));

import { KernelSigner } from "../src/KernelSigner.js";

describe("KernelSigner wallet choice", () => {
  it("openSessionWithApiStamper uses the person's wallet when car-custody is listed first", async () => {
    turnkey.getWallets.mockResolvedValue({
      wallets: [
        { walletId: "custody", walletName: "car-custody" },
        { walletId: "own", walletName: "Default Wallet" },
      ],
    });
    turnkey.getWalletAccounts.mockResolvedValue({
      accounts: [{ address: "0x1111111111111111111111111111111111111111" }],
    });
    const signer = new KernelSigner({
      rpcUrl: "http://rpc.test",
      bundlerUrl: "http://bundler.test",
      paymasterUrl: "http://paymaster.test",
      environment: "dev",
      useSessionKey: true,
      sessionTimeoutSeconds: "60",
    } as never);
    const kernel = vi.spyOn(signer, "_createKernelAccount").mockResolvedValue({} as never);
    await signer.openSessionWithApiStamper("sub", {});
    expect(turnkey.getWalletAccounts).toHaveBeenCalledWith({ organizationId: "sub", walletId: "own" });
    expect(kernel).toHaveBeenCalled();
  });
});
