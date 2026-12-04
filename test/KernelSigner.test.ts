import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { ApiKeyStamper } from "@turnkey/api-key-stamper";
import { beforeEach, describe, expect, it, vi } from "vitest";

const turnkey = vi.hoisted(() => ({
  getWallets: vi.fn(),
  getWalletAccounts: vi.fn(),
  stampLogin: vi.fn(),
  createReadWriteSession: vi.fn(),
  /** The stamper of each TurnkeyClient getWallets was called on. */
  walletStampers: [] as unknown[],
}));

vi.mock("@turnkey/http", () => ({
  TurnkeyClient: class {
    constructor(
      _config: unknown,
      readonly stamper: unknown
    ) {}
    getWallets = (input: unknown) => {
      turnkey.walletStampers.push(this.stamper);
      return turnkey.getWallets(input);
    };
    getWalletAccounts = turnkey.getWalletAccounts;
    stampLogin = turnkey.stampLogin;
    createReadWriteSession = turnkey.createReadWriteSession;
  },
}));

import { KernelSigner } from "../src/KernelSigner.js";

const config = {
  rpcUrl: "http://rpc.test",
  bundlerUrl: "http://bundler.test",
  paymasterUrl: "http://paymaster.test",
  environment: "dev",
  useSessionKey: true,
  useWalletSession: true,
  sessionTimeoutSeconds: "60",
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  turnkey.walletStampers.length = 0;
  turnkey.getWallets.mockResolvedValue({
    wallets: [
      { walletId: "custody", walletName: "car-custody" },
      { walletId: "own", walletName: "Default Wallet" },
    ],
  });
  turnkey.getWalletAccounts.mockResolvedValue({
    accounts: [{ address: "0x1111111111111111111111111111111111111111" }],
  });
  turnkey.stampLogin.mockResolvedValue({ activity: { result: { stampLoginResult: { session: "session.jwt" } } } });
});

function signer() {
  const s = new KernelSigner(config);
  const kernel = vi.spyOn(s, "_createKernelAccount").mockResolvedValue({} as never);
  return { s, kernel };
}

const passkeyStamper = { stamp: vi.fn() };

/** The three ways KernelSigner opens a session with the passkey. */
const paths: [string, (s: KernelSigner) => Promise<void>][] = [
  ["init", (s) => s.init("sub", passkeyStamper)],
  ["passkeyToSession", (s) => s.passkeyToSession("sub", passkeyStamper)],
  [
    "openSessionWithPasskey",
    async (s) => {
      await s.passkeyInit("sub", "0x1111111111111111111111111111111111111111", passkeyStamper);
      await s.openSessionWithPasskey();
    },
  ],
];

describe("KernelSigner wallet choice", () => {
  it("openSessionWithApiStamper uses the person's wallet when car-custody is listed first", async () => {
    const { s, kernel } = signer();
    await s.openSessionWithApiStamper("sub", {});
    expect(turnkey.getWalletAccounts).toHaveBeenCalledWith({ organizationId: "sub", walletId: "own" });
    expect(kernel).toHaveBeenCalled();
  });
});

describe.each(paths)("KernelSigner.%s opens the session with STAMP_LOGIN", (_name, open) => {
  it("sends one ACTIVITY_TYPE_STAMP_LOGIN with a fresh compressed P-256 key, and no CREATE_READ_WRITE_SESSION", async () => {
    const { s } = signer();
    const before = Date.now();
    await open(s);
    expect(turnkey.createReadWriteSession).not.toHaveBeenCalled();
    expect(turnkey.stampLogin).toHaveBeenCalledTimes(1);
    const [req] = turnkey.stampLogin.mock.calls[0]!;
    expect(req).toEqual({
      organizationId: "sub",
      type: "ACTIVITY_TYPE_STAMP_LOGIN",
      timestampMs: expect.stringMatching(/^\d+$/),
      parameters: {
        publicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
        expirationSeconds: "60",
        invalidateExisting: false,
      },
    });
    expect(Number(req.timestampMs)).toBeGreaterThanOrEqual(before);
    // Expiry bookkeeping is as before: 75% of the session timeout.
    expect(s.passkeySessionClient.expires).toBe(Number(req.timestampMs) + 60 * 0.75 * 1000);
    expect(s.hasActiveSession()).toBe(true);
  });

  it("the session's stamper is an ApiKeyStamper over that very key pair, and the wallets are read with it", async () => {
    const { s } = signer();
    await open(s);
    const publicKey = turnkey.stampLogin.mock.calls[0]![0].parameters.publicKey as string;
    const session = turnkey.walletStampers.at(-1);
    expect(session).toBeInstanceOf(ApiKeyStamper);
    const stamper = session as ApiKeyStamper;
    expect(stamper.apiPublicKey).toBe(publicKey);
    // The private key is the public key's: its stamp verifies under the key sent to Turnkey.
    expect(p256.getPublicKey(hexToBytes(stamper.apiPrivateKey), true)).toEqual(hexToBytes(publicKey));
    const { stampHeaderValue } = await stamper.stamp("payload");
    const stamp = JSON.parse(Buffer.from(stampHeaderValue, "base64url").toString("utf8"));
    expect(stamp.publicKey).toBe(publicKey);
    expect(
      p256.verify(hexToBytes(stamp.signature), sha256(utf8ToBytes("payload")), hexToBytes(publicKey), {
        prehash: false,
        format: "der",
        lowS: false,
      })
    ).toBe(true);
  });

  it("uses a new key each time", async () => {
    const a = signer();
    await open(a.s);
    const b = signer();
    await open(b.s);
    const [first, second] = turnkey.stampLogin.mock.calls.map((c) => c[0].parameters.publicKey);
    expect(first).not.toBe(second);
  });

  it("an answer without a session throws a clear error, and no wallet is read with a session key", async () => {
    turnkey.stampLogin.mockResolvedValue({ activity: { result: {} } });
    const { s } = signer();
    await expect(open(s)).rejects.toThrow(/STAMP_LOGIN returned no session/);
    expect(turnkey.walletStampers.some((x) => x instanceof ApiKeyStamper)).toBe(false);
  });
});
