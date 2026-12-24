# Accounts v2

TypeScript SDK for running DIMO accounts non-custodially, shipped as subpath modules of `@dimo-network/transactions`. Node 20+, browsers and React Native. All are ESM and CommonJS, with types for each.

- `@dimo-network/transactions/accounts/core`: pure encoding and verification code. No `@turnkey/*`, `viem`, `@zerodev/*` or `fetch` imports (checked in the build output by `check:dist`, which `npm run build` runs, and restricted in `src/accounts/core` by `.eslintrc.cjs`, which `npm run lint:accounts` applies).
- `@dimo-network/transactions/accounts/auth`: `signIn`, `appSignInCode`, `redeemSignInCode`, the DPoP helpers (`generateDpopKey`, `dpopKeyFromKeyPair`, `createDpopProof`, `jwkThumbprint`, `normalizeHtu`), `authedFetch`, `WebCryptoP256Signer`, the `Session`/`Scope`/`SdkConfig`/`Signer` types and the errors they throw. It loads no smart-account, passkey or Turnkey code, so no `viem`, `@zerodev/*` or `@turnkey/*`: an app that only signs in with a device key ships about 90 KB minified instead of about 330 KB.
- `@dimo-network/transactions/accounts/directory`: `DirectoryClient`, `verifyAuditLog` and the directory errors, with the same guarantee.
- `@dimo-network/transactions/accounts`: the `auth` and `directory` exports plus the signers and account flows. It imports `viem`, `@zerodev/sdk`, `@zerodev/ecdsa-validator` and `@turnkey/http` when it loads (all four are dependencies of this package, so they install with it); the three entries above import none of them, so code that only needs them should import those and keep the rest out of its bundle. Every class and function is one shared copy across the entries, so `instanceof` works whichever entry threw.

The package's main entry, `@dimo-network/transactions`, does not re-export any of them, and the accounts modules do not load it.

## Usage

Every network call takes the same config first, then one arguments object: `fn(cfg, args)`, with `session` or `address` as named fields (`getMe(cfg, { session })`, `recordSignIn(cfg, { session, deviceKey })`, `lookupByWallet(cfg, { address })`). Two exceptions: `authedFetch(cfg, session)` returns a fetch function, and `resumeDelete(cfg, pending, opts)` takes the saved `PendingDeletion` as its second argument. `cfg.fetchImpl` is the only fetch the SDK uses (accounts, dauth, the directory and the chain RPC); it defaults to the global fetch and is always called unbound, so `window.fetch` is fine. Base URLs may have trailing slashes.

```ts
import {
  type SdkConfig,
  WebCryptoP256Signer,
  generateDpopKey,
  signIn,
  addDeviceKey,
} from "@dimo-network/transactions/accounts";

const cfg: SdkConfig = {
  accountsUrl: "<accounts base URL>",
  dauthUrl: "<dauth base URL>",
  directoryUrl: "<did-directory base URL>",
  turnkeyParentOrgId: "<Turnkey parent org id>",
  rpcUrls: { 137: "<Polygon RPC URL>" },
};

const device = await WebCryptoP256Signer.generate();
const dpopKey = await generateDpopKey();

// The wallet (a Turnkey signer) adds the device key; the device key co-signs as proof of possession.
await addDeviceKey(cfg, { did, wallet, newKey: device });

// Sign in with the device key. audience defaults to [cfg.accountsUrl].
const session = await signIn(cfg, {
  did,
  signer: device,
  fragment: "signing",
  scope: ["read", "write"],
  dpopKey,
});
session.scopes; // what dauth granted
```

DPoP proofs (`signIn`'s token request, `authedFetch`, `createDpopProof`) normalise `htu` with `normalizeHtu` as did-directory's `pkg/dpop` does (cross-repo contract 4; the shared vectors are `test/accounts/fixtures/htu-vectors.json`): scheme and host lowercased, `:443`/`:80` dropped for https/http, query and fragment dropped, and the path in its percent-encoded form, with no trailing slash added or removed. `htm` is the upper-cased method, which `authedFetch` also sends. Bare-origin URLs (no path, such as `https://example.com`) are unsupported for DPoP. Known divergences from Go that no vector covers: the SDK drops userinfo and Go keeps it; Go escapes `|` in the path and the SDK does not; the SDK (WHATWG) resolves dot segments, reads `\` as `/` and compresses IPv6 hosts, and Go does none of these. Use plain URLs without those forms.

Key changes (`addDeviceKey`, `removeDeviceKey`, `setAliases`) read the directory head, verify its whole audit chain (CIDs, prev links, DID derivation, signatures) and only then sign; a tampered head throws `DirectoryIntegrityError` before the wallet is asked. They are idempotent: when the head already has the change they return its cid without signing, so after an unknown outcome (`NetworkError`, `DirectoryUnavailableError`) just call them again.

Fragments are reused (recovery removes `signing` and adds a new device key under the same name), so pass `key` to `removeDeviceKey`: `removeDeviceKey(cfg, { did, wallet, fragment: "signing", key: device.didKey })` removes the fragment only while it still holds that did:key. A stale retry after a re-add is refused with `PolicyError` `fragment_invalid` ("fragment now holds a different key") instead of deleting the new key. Without `key` the fragment alone decides. The other way round, `addDeviceKey` will not bring back a key that an earlier entry of the audit log had and the head no longer has: a stale retry after a removal is refused with `PolicyError` `key_removed`, before anything is signed. Pass `allowReAdd: true` to add a removed key again on purpose.

### Account helpers

```ts
import { createAccount, getMe, recordSignIn, lookupByWallet, claimDid } from "@dimo-network/transactions/accounts";

// Sign up (public route). With `signingKey` the SDK signs the proof of possession over
// "DIMO accounts v2 signup\nemail: <trimmed, lowercased>\nkey: <didKey>", verifies it
// locally, and sends { didKey, proof }. 409 is AccountsError code "conflict", or
// LinkRequiredError ("link_required") for an existing v1 account: see below.
// A code proof is sealed and verified as loginWithEmail does (see Email codes); accounts
// gets { codeId, verificationToken } and a client signature, and makes the first session.
const { account, session, sessionKey } = await createAccount(cfg, {
  email,
  proof: { codeId, code, encryptionTarget }, // or { idToken }
  signingKey: device,
  smartAccount: { chain: "POLYGON" },
});

// GET /me (scope "read"): the AccountView, or null when accounts has no user.
const me = await getMe(cfg, { session });

// POST /me/sign-ins (scope "write"): record that this device key signed in.
await recordSignIn(cfg, { session, deviceKey: device.didKey });

// GET /accounts/by-wallet/{address} (public): the account's DID, or null.
const did = await lookupByWallet(cfg, { address: walletAddress });
```

With a code proof, `createAccount` verifies the code before it posts the signup, so a wrong code is `/email-codes/verify`'s 401 and no account is made. `session` and `sessionKey` come back when accounts made the first session (`sessionKey` defaults to a fresh pair; pass your own as `sessionKey`). A repeat call verifies the code again, which fails once the code has been used: if the signup's answer is lost, request a new code. `sessionKey` is ignored with an id token.

`createAccount` answering 409 `link_required` throws `LinkRequiredError` (an `AccountsError`): the email belongs to an existing v1 account that signup can't take over, because its email was never proven or its user is already a root of the sub-org. Don't retry signup. Log in with the account's v1 passkey (`loginWithPasskey`, then a Turnkey signer for its wallet) and call `claimDid`, which creates the DID and links it with `PUT /api/v2/me/did`.

### Email codes (Turnkey's OTP flow, sealed on the device)

```ts
import { requestEmailCode, loginWithEmail } from "@dimo-network/transactions/accounts";
import { ApiKeyStamper } from "@turnkey/api-key-stamper";

// accounts answers the same way whether or not it sent anything. channel defaults to "email".
const { codeId, encryptionTarget } = await requestEmailCode(cfg, { email, channel: "sms" });

// The person types the code. sessionKey defaults to a fresh P-256 pair.
const login = await loginWithEmail(cfg, { email, codeId, code, encryptionTarget });
login.session; // OTP_LOGIN_V2's session JWT (expiry and ids)
const stamper = new ApiKeyStamper({
  apiPublicKey: login.sessionKey.publicKey,
  apiPrivateKey: login.sessionKey.privateKey,
});
```

The code never leaves the device as it is. `loginWithEmail` seals it, with the session public key, to Turnkey's enclave (`@turnkey/crypto`'s `encryptOtpCodeToBundle`, which first checks the enclave's signature on `encryptionTarget`), trades the sealed bundle at `POST /api/v2/email-codes/verify` for a verification token bound to the session key, signs `buildLoginSignatureMessage(verificationToken, sessionPublicKey)` with that key (P-256, SHA-256, raw `r||s` hex: what `ApiKeyStamper.sign(message, SignatureFormat.Raw)` gives), and sends the token and the signature to `POST /api/v2/login/email`. Turnkey's `OTP_LOGIN_V2` then makes the session key an expiring API key of the account's user, so stamp Turnkey requests with it, and keep its private key on the device. Whoever relays the bundle and the token can't use them without that key. `@turnkey/crypto` loads on the first seal (a dynamic import), so an app's bundler can keep it off screens that never take a code.

Errors before anything is sent: `UsageError` `key_pair_invalid` (a `sessionKey` whose `publicKey` isn't the compressed public key of its `privateKey`), `TurnkeyError` `encryption_target_invalid` (a target Turnkey's enclave didn't sign: request a new code). A wrong, used or expired code is accounts' 401 from `/email-codes/verify`, and `/login/email` is never called. A token bound to another key is `AccountsError` `invalid_response`, and nothing is signed for it.

`buildLoginSignatureMessage` is the SDK's copy of `@turnkey/core`'s `getClientSignatureMessageForLogin(...).message` (a test pins the two together; the SDK doesn't depend on core). It decodes the token payload as proper base64url; core 2.12.0 uses `atob`, which throws on a payload with `-` or `_`.

`loginWithEmail` answers an `EmailLoginResult`: the `LoginResult` fields, `session`, the `sessionKey` it used, `emailVerified` (the account's email was proven) and `otherCredentials` (its sub-org holds a passkey or API key this login did not create). Open signup lets anyone make an account for an email address with their own passkey and signing key, so `emailVerified: false` with `otherCredentials: true` means someone else may already control the wallet and the DID: warn the user, or stop, before they link vehicles or receive funds. An answer without `session` and both booleans is `AccountsError` `invalid_response`.

`loginWithPasskey` refuses a passkey that belongs to an org's Turnkey sub-org with `TurnkeyError` `org_sub_org`, right after whoami and before any other read. accounts names every org sub-org `DIMO org <uuid>` and a person's `DIMO <email>`; the SDK checks whoami's `organizationName` for the `DIMO org ` prefix. The org's `org-root` wallet sits at the person wallet path, so without the check an org passkey picked at login (the browser can offer both) would look like an account without a DID, and `claimDid` would make a person DID rooted in the org's key. Ask the user for their own passkey. The check guards against picking the wrong passkey; it is not a security boundary. It trusts a naming convention and the `organizationName` Turnkey returns, and a whoami without that name logs in as before.

`claimDid` signs in with scopes `read` and `write` (a wider `scope` is allowed, a narrower one is a `UsageError`) and returns `{ did, session, account }`, where `account` is the `AccountView` that `PUT /me/did` answered with (or `GET /me`, on a repeat that confirms an earlier link). `getMe` and `recordSignIn` fail fast with `UsageError` `scope_missing` before any request when the session lacks the scope. The DID `claimDid` creates is always wallet-only (`{ wallet }`, no services, no aliases): accounts links nothing else, and refuses any log other than that one genesis. With a `signingKey`, `claimDid` submits the wallet-only genesis, signs in with `#wallet`, sends `PUT /me/did` with no body, and only once the link succeeded (DIMO is then off the root) adds `#signing` with a wallet-signed key update (`addDeviceKey`). If that last step fails, the DID is already linked: call `claimDid` again with the same arguments and it finishes adding the key (an earlier attempt whose answer was lost is recognised, and the link is confirmed with `GET /me`). Any other existing state, including a genesis that carries `#signing`, throws `UnexpectedDidStateError` (`did_unexpected_state`, `linked: false`) before signing in; the caller's own `#signing` update on a DID the account is not linked to is `did_unlinkable` (accounts links only a bare genesis, so that DID can never be claimed). Right after the link, with or without a signing key, `claimDid` reads the verified log again: an operation the previous wallet signer appended before the handover (one accounts' check did not see) is `UnexpectedDidStateError` with `linked: true`, and `#signing` is never built on it. The DID is linked by then and only the wallet can sign it: remove the listed keys with `removeDeviceKey`, then add the signing key with `addDeviceKey`. When a v1 sub-org that DIMO has already left still holds the end user's phone number on Turnkey, `PUT /me/did` answers 409 `remove_phone_first` and `claimDid` throws `RemovePhoneFirstError` (an `AccountsError`): call `removePhone(turnkey, { subOrganizationId })` with the user's own Turnkey session for the sub-org (their passkey or email-login session stamper; `userId` defaults to the stamping user), then `claimDid` again. `claimDid` retries `PUT /me/did` up to 3 times when accounts answers 503 `unavailable` (directory propagation lag), honouring `Retry-After` (default 1 s, capped at 5 s).

Every error is an `AccountSdkError` with a stable `code`; branch on the class or the code, never the message. The exception is Turnkey errors from a `TurnkeyClient` you pass in (`@turnkey/http`'s `TurnkeyRequestError`, as for an expired session key): `removePhone`, `attachPhone` and `detachPhone`, among others, let them propagate as they are. The SDK's own error classes (`PolicyError`, `UsageError`, `TurnkeyError`, `EncodingError`, `GasProxyError`, `DeleteIncompleteError`) type `code` as a union of literals. `AccountsError.code` stays a `string`: it is the accounts server's own code from its `{error:{code,message}}` envelope, which is open, so new codes can appear without an SDK release. `AccountsError.retryAfterSeconds` is the response's `Retry-After` when it was an integer number of seconds (an HTTP-date is ignored). `AccountsError.details` holds the envelope's other fields, and is undefined when there are none.

`deploySmartAccount` and `sendUserOperation` need a session with scope `write`, and refuse an RPC (`cfg.rpcUrls[chainId]`) whose `eth_chainId` is another chain with `UsageError` `chain_mismatch`, before anything is signed. Each provider attempt prepares the UserOp, signs it and sends it. The gas proxy answering 401, 403 or 429 is about this session, not the provider, so the SDK stops and throws `GasProxyError` (`status`, `provider`, and for 429 `retryAfterSeconds`) instead of trying the next provider. Any other failure before the send (sponsorship, estimation, a 5xx) falls through to the next provider, which prepares and signs again with the same nonce: the SDK reads the EntryPoint nonce once per call, so at most one op per call can ever be included, even when a provider's error looked like a refusal but its bundler took the op. At the send, only a definite refusal falls through: a JSON-RPC error with a numeric code other than `-32603`, or another HTTP 4xx. Every other send failure (a timeout, a network error, a body that cannot be read or parsed, HTTP 5xx, `-32603`), and a 2xx whose `result` is not the op's hash (compared case-insensitively), may have reached the bundler, so it never falls through: the SDK asks the same provider once for the op's hash (computed locally before the send) and returns it if the answer carries the op, else throws `UserOperationUnknownError` (`userOpHash`, `provider`, `nonce`). That lookup can come back empty even when the provider accepted the op (still in flight, or a bundler that indexes only included ops), so the op may still land: poll the receipt for `userOpHash`, or the account's EntryPoint nonce against `nonce`, before sending again. The send waits up to 30 s (longer than the proxy's own 25 s wait for the bundler, so the proxy's 504 arrives first); every other proxy request (sponsorship, gas price, estimation, lookups, receipts) waits 10 s, so a hung call falls through quickly. The proxy transport does not retry on its own.

### Phone codes (US and Canada)

Signing in with a texted code:

```ts
import {
  attachPhone,
  getPhoneCodeStatus,
  loginWithEmail,
  loginWithPhone,
  NoPhoneAccountError,
  provePhoneCode,
  requestPhoneCode,
  toUsPhone,
} from "@dimo-network/transactions/accounts";

const { signIn, offers, country } = await getPhoneCodeStatus(cfg); // what to show

const phone = toUsPhone("(212) 555-0123"); // "+12125550123": the calls send `phone` as given
const { codeId, encryptionTarget } = await requestPhoneCode(cfg, { phone });
const proof = await provePhoneCode(cfg, { phone, codeId, code, encryptionTarget }); // good for 10 minutes

let session, subOrganizationId;
try {
  ({ session, subOrganizationId } = await loginWithPhone(cfg, { proof, deviceKey }));
} catch (e) {
  if (!(e instanceof NoPhoneAccountError)) throw e;
  // The number signs in to no account. Sign in (or up) by email with the same key, then attach it.
  ({ session, subOrganizationId } = await loginWithEmail(cfg, { ...emailCode, sessionKey: proof.sessionKey }));
  // `turnkey` stamps with proof.sessionKey, which is now a key of the account's Turnkey user.
  await attachPhone(cfg, turnkey, { session, subOrganizationId, proof }); // it can ask first: see below
}
```

Someone signed in adds a number. `turnkey` stamps with their current session key; the proof has a key of its own:

```ts
import {
  AccountsError,
  attachPhone,
  detachPhone,
  provePhoneCode,
  requestPhoneCode,
} from "@dimo-network/transactions/accounts";

const { codeId, encryptionTarget } = await requestPhoneCode(cfg, { phone, session });
const proof = await provePhoneCode(cfg, { phone, codeId, code, encryptionTarget });

const agreed: { replace?: boolean; move?: boolean } = {}; // what the person has said yes to so far
let me;
while (!me) {
  try {
    me = await attachPhone(cfg, turnkey, { session, subOrganizationId, proof, ...agreed });
  } catch (e) {
    if (!(e instanceof AccountsError)) throw e;
    if (e.code === "has_other_phone" && (await confirmReplace(e.details?.last2))) agreed.replace = true;
    else if (e.code === "on_another_account" && (await confirmMove())) agreed.move = true;
    else throw e;
  }
}

await detachPhone(cfg, turnkey, { session, subOrganizationId }); // takes the number off again
```

The code is sealed on the device as an email code is, and `loginWithPhone` answers what `loginWithEmail` does, with the account's `email`. `requestPhoneCode` answers the same way whether or not the number is on an account. `attachPhone` and `detachPhone` answer the account as `GET /me` does, where `phone` is `{ number, verifiedAt }` or null. An accounts service without phone numbers sends no `phone`, which reads as null.

What the refusals mean, all `AccountsError`:

| Call                                                | Answer                                  | Next step                                                                                                         |
| --------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `requestPhoneCode`                                  | 400 `phone_unsupported`                 | Not a US or Canada number: ask for another                                                                        |
| `requestPhoneCode`                                  | 400 `phone_refused`                     | The number can't get texts: ask for another                                                                       |
| `provePhoneCode`                                    | 401 `unauthenticated`                   | The code is wrong, used or expired. The third wrong try spends it: offer a new code                               |
| `loginWithPhone`                                    | 404 `not_found` (`NoPhoneAccountError`) | Sign in or up by email, then `attachPhone`                                                                        |
| `loginWithPhone`                                    | 401 `unauthenticated`                   | The proof is used up, over 10 minutes old or doesn't check out: ask for a new code                                |
| `attachPhone`                                       | 409 `has_other_phone`                   | The account has another number, ending in `details.last2`: ask the person, then add `replace: true`               |
| `attachPhone`                                       | 409 `on_another_account`                | The number is on another account: ask the person, then add `move: true`                                           |
| `attachPhone`                                       | 409 `moved_recently`                    | A number moves once in 24 hours: try again tomorrow                                                               |
| `attachPhone`                                       | 409 `cannot_hold_phone`                 | The account's email isn't verified, or the person can't change their own Turnkey account: only support can fix it |
| `attachPhone`                                       | 410 `phone_code_expired`                | The proof is used up or over 10 minutes old: ask for a new code                                                   |
| `requestPhoneCode`, `loginWithPhone`, `attachPhone` | 503 `phone_off`                         | Texted codes are switched off, or off for this number: offer email, and don't retry                               |
| any                                                 | 429 `rate_limited`                      | Wait `retryAfterSeconds`                                                                                          |
| any                                                 | 503 `unavailable`                       | Send the same call again shortly                                                                                  |

**Two questions can follow each other.** accounts asks one thing at a time. An account that has another number, taking one that is on someone else's account, gets `has_other_phone` and then `on_another_account`. Keep the flags the person already agreed to and add the new one, as above: with `move: true` alone, accounts asks about `has_other_phone` again.

**A code is proven once.** `provePhoneCode` spends the code when it succeeds, so keep the proof: proving the same code again is a 401. After a 503 `unavailable` from `loginWithPhone` the proof is still good, so send the same call again.

**When an answer is lost** (`NetworkError`), the call may have worked. Send it again as it was. `attachPhone` with the same proof and the same flags succeeds even if the first one did. `provePhoneCode` may have spent the code, and `loginWithPhone` the proof: a 401 then means "ask for a new code".

**`NoPhoneAccountError` doesn't mean that no account has the number.** One may, while its email isn't verified or Turnkey no longer holds the number for it. So `on_another_account` or `cannot_hold_phone` can still follow from `attachPhone`.

After a texted code accounts itself emails the account about the sign-in. Pass `deviceKey` (the one `recordSignInWithSession` takes) to `loginWithPhone`, and to `loginWithEmail` when its code went by `sms`, and accounts sends no email for a device it knows. Call `recordSignInWithSession` after the other sign-ins: an emailed code, a passkey or a sign-up.

A `PhoneCodeProof` holds the number, a token and the session's private key. Keep it in memory: not in a log, an analytics event or a route's params. Errors made from accounts' answers to these calls carry none of them, nor the code or the session you passed: the SDK cuts them, and anything shaped like a US or Canada number, out of the message and `details`. Turnkey errors propagate as they are from `attachPhone` and `detachPhone`; accounts was then not asked, and nothing changed.

Don't log a `/me` answer: its `phone` is the person's number.

### Deleting the account

`deleteAccount(cfg, { session, wallet, turnkeyWithUserStamper, subOrganizationId, deleteWithoutExport })` needs a session with scope `approve`, signed in with the wallet (`fragment: "wallet"`): dauth grants `approve` only when the key that signed in is also a rotation key of the DID, and answers any other key with 403 `key_not_allowed`, which `signIn` throws as `KeyNotAllowedError` (a `SigninError`; `fragment` names the key that signed). The SDK never picks another key for you. Before anything is signed or forgotten, it checks that `subOrganizationId` holds an Ethereum account with the wallet's address, else `TurnkeyError` `sub_org_mismatch`: a stamper that reaches other sub-orgs (an org founder's passkey reaches the org's root sub-org) can never delete the wrong one. `resumeDelete` checks the stored sub-org again, and that `pending.walletAddress` is the address of the key that signed the tombstone, whenever the Turnkey step is still to do: before `DELETE /me` when that step is still to do too (so a wrong sub-org makes accounts forget nothing), and otherwise before the Turnkey delete.

While the account is the only admin of an org, accounts refuses `DELETE /me` with 409 `sole_org_admin`, and `deleteAccount` (or `resumeDelete`) throws `SoleOrgAdminError` (an `AccountsError`): nothing was deleted, `deleteAccount` drops the tombstone it signed (`resumeDelete` leaves your `pending` as it was), and the Turnkey sub-org and the DID are untouched. Its `orgs` lists the org DIDs, from the response body's `orgs` field (DID strings or `{ did }` objects), or, when that yields none, from the DIDs the message names (it can be empty). Give each listed org another admin, then call `deleteAccount` again.

Once any entry of the DID's verified log names a `dimo_org_host` (the person opened a repository, so may hold cars), `deleteAccount` also needs `cars`, the person's cars context (a `CarsContext` will do; it reads `person`, `directory` and `orgHost`), else `UsageError` `cars_required`; whenever `cars` is passed, the gate runs. Before anything is signed it reads each car of the person's `vehicleControl` records from its verified audit log (never `/control`, which a mirror could misreport) and throws `CarsActiveError` while any car blocks: `cars` lists their DIDs and `reasons` says why each does. `controls`: the person's opening opens its final era (delete or sell it). `holds_custody`: the head's rotation key is an Ethereum account of the sub-org being deleted, as after a sale that never rotated custody to the buyer, or the person's own revoke_since (delete it, or have its custody rotated). `unconfirmed`: the directory does not show the car yet, as a mirror lags a fresh car by seconds (retry; one that stays unknown was never finished: `finishCar`, then delete it). Deleted cars, and cars sold with custody rotated to the buyer, do not block. `resumeDelete` takes the same `cars` and runs the gate again before it stamps a fresh deletion, so a car added or received in between stops it; it reads the sub-org only when a car needs the custody check. The gate is a safety net, not a lock: the person is root of their own sub-org.

A failure after signing throws `DeleteIncompleteError` (or `DeleteHeadMovedError`); its `pending` (a `PendingDeletion`) finishes the deletion through `resumeDelete` without signing again. A `PendingDeletion` is a bearer credential: its `signedTombstone` deactivates the DID for good, for whoever submits it, as long as the head has not moved, even if the user changes their mind. Keep it on the device only (IndexedDB, the platform keystore); never log it or send it to a server or an error reporter. On the error, `pending` is non-enumerable, so `JSON.stringify(err)` and reporters that copy an error's own fields (Sentry's ExtraErrorData) leave it out.

## Cars and sharing

A person's cars and who may read them live in the person's own repository on an org host. The flows take a `CarsContext`: `person` (the DID), `wallet` (a `Signer` that is a rotation key of the DID), `directory` (`DirectoryClient`), `orgHost` (`OrgHostClient`), `orgHostUrl` (the host the DID will name), `custody` (a `CarCustody`) and an optional `now`.

```ts
import {
  acceptTransfer,
  addCar,
  carAccess,
  claimCar,
  decodeTransferAcceptance,
  decodeTransferStart,
  deleteCar,
  encodeTransferAcceptance,
  encodeTransferStart,
  finishCar,
  listCars,
  listShares,
  moveCar,
  openRepository,
  OrgHostClient,
  revokeShare,
  sellCar,
  shareCar,
  startTransfer,
  TurnkeyCarCustody,
} from "@dimo-network/transactions/accounts";

const orgHost = new OrgHostClient({
  url: orgHostUrl,
  // A session for the org host audience whose scopes include `scope`. With { fresh: true } (asked
  // after a 401 "token expired") drop the cache and sign in again.
  sessions: async (scope, opts) => mySession(scope, opts?.fresh),
});
const custody = new TurnkeyCarCustody({ client: turnkeyClient, organizationId: subOrganizationId });
const ctx = { person: did, wallet, directory, orgHost, orgHostUrl, custody };

await openRepository(ctx); // once per person
const car = await addCar(ctx); // { did, finished, error? }
if (!car.finished) await finishCar(ctx, car.did);
const cars = await listCars(ctx);
const { uri } = await shareCar(ctx, { vehicle: car.did, to: appDid, abilities: ["telemetry:read"] });
await listShares(ctx);
await carAccess(ctx, car.did);
await revokeShare(ctx, uri);
await moveCar(ctx, otherAccountCtx, car.did, { clockOffsetMs: session.clockOffsetMs }); // to another account of the owner's
await deleteCar(otherAccountCtx, { car: car.did, mode: "soft", clockOffsetMs: session.clockOffsetMs });

// A sale, on two devices: the seller's code, the buyer's answer, the seller's choice.
const startCode = encodeTransferStart(await startTransfer(sellerCtx, car.did)); // seller shows it
const acceptanceCode = encodeTransferAcceptance(await acceptTransfer(buyerCtx, decodeTransferStart(startCode))); // buyer shows it
const sale = await sellCar(sellerCtx, car.did, decodeTransferAcceptance(acceptanceCode), {
  erasable: false, // "Let the new owner delete your data from before the sale?" No (default) / Yes
  clockOffsetMs: session.clockOffsetMs,
}); // { car, era, summaryGrant, priorEra }
await claimCar(buyerCtx, car.did); // buyer polls: UsageError "not_yet" until the sale lands
```

`openRepository` needs the wallet to sign DID updates and a session with scope `approve` (for the register call). In order: it reads the head and publishes `services.dimo_org_host` (`PolicyError` `service_conflict` when the DID already names another host, before anything is written); registers the person with the org host (a 409 means it is registered: the key is read instead); then publishes the host's P-256 `#dimo_org` key. Each step reads the head first and submits nothing when the head already has it, so a run that stopped anywhere can run again, and a finished repository makes no request. It returns `{ dimoOrgKey }`.

`addCar` needs an open repository, a session with scope `write`, and the owner's Turnkey session in `custody`. In order: it creates the next custody key (an account of the `car-custody` wallet, created with the first key); draws a salt and writes the opening `{ controller, era: 0, salt }` to `network.dimo.org.vehicleControl` under the car's DID; then signs the car's genesis with the custody key and submits it. The DID is derived from the unsigned genesis, so it is known before anything is written. If the submit fails, `addCar` returns `{ did, finished: false, error }`, where `error` is the submit's failure, and keeps the opening. If the opening write fails, `addCar` rejects and submits nothing. `finishCar` (same context) reads the opening, recomputes the commitment, finds the custody key whose genesis derives the car and submits it; it does nothing when the DID exists, and throws `PolicyError` `custody_key_missing` when this custody holds no such key. `listCars` (scope `read`) lists the opening records, each with `finished` (the directory knows the DID) and a `state` from the directory's `/control` (`DirectoryClient.control`) and the person's opening: `active` (the opening opens the current era), `deleted-soft` or `deleted-hard` (the opening opens the final era, which the person's tombstone closed; `deletedAt` is when), `moved` (the opening is for the final era and once opened it, but no longer does: the person moved the car to another account of theirs), `incoming` (a sale or move to the person that has not landed: the opening is for an era after the final one, or for the final era with no operation of the car's log ever committed to it), `sold` (the opening is for an earlier era than the final one), or `unfinished` (the directory does not know the DID). `listCars` reads a car's audit log only to tell `moved` from `incoming`; when the directory will not serve that log (a network error, a 5xx), the car lists as `moved`. An `incoming` car can stay `incoming` for good: the seller sold to someone else or gave up, or a move to this account never landed and the owner gave up. `claimCar` tells the first case apart (`car_not_controlled`: that era is another's, so the sale can never land), so call it to label such a car; there is no call yet that removes the opening, so the car keeps listing until one exists.

`deleteCar(ctx, { car, mode, clockOffsetMs })` (scope `read`, for the opening and, for hard, the commit log) deactivates a car the person controls with a tombstone signed by its custody key, which carries the delete marker `"dimo_delete": {"type": "DimoDeleteMode", "endpoint": mode}` and `effectiveAt`, the device clock plus `clockOffsetMs` (pass the session's), to the second and never before the current era's start. `soft` closes the final era and keeps its history for the grants that keep history, as a sale does; `hard` refuses everything inside the final era, the person included, and its stored data is erased. Hard also walks back from the final era, across the person's own revoke_since and across a sale whose seller consented (a transfer with the erasable prior-era marker), and stops at an era a protected sale or the genesis opened: the result's `priorErasErased` lists the earlier eras it also erases (from the car's log; they may be a previous owner's), and `priorErasRetained` lists the earlier eras the person also controlled that the walk does not reach (by their own openings in the versions of their `vehicleControl` record: before selling the car and buying it back under a protected sale), which keep their history. Tell the person both. `priorErasRetained` is `null` when the org host will not serve the commit log, which does not stop the delete. `previewCarDelete(ctx, { car, mode })` reads the same without signing, `{ state, priorErasRetained, priorErasErased }`, so the person can confirm first. Its `state` comes from the car's log alone, so a car the person moved to another account of theirs reads `sold` there, where `listCars` says `moved`; either way only `active` can be deleted. Before signing, `deleteCar` throws `UsageError` `car_unknown` (no opening), `DeactivatedError` (already deleted), `UsageError` `car_not_controlled` (the opening does not open the current era: sold) or `PolicyError` `custody_key_missing`. Nothing is revoked: the marker makes the org host refuse or close the era for every grant. A failure after signing is `CarDeleteIncompleteError`. With `car_delete_incomplete`, `resumeCarDelete(ctx, err.pending)` submits the stored tombstone without signing again. With `car_delete_clock_skew`, the directory refused the effectiveAt as more than 5 minutes from its clock: pass `clockOffsetMs` (or fix the device clock) and call `deleteCar` again. With `car_delete_stale`, the tombstone can never apply; when another tombstone deleted the car first, `appliedMode` is its mode (a hard delete can lose to a concurrent soft one), else call `deleteCar` again. `pending` is a bearer credential like `PendingDeletion` and is non-enumerable on the error. Don't publish or release `mode: "hard"` until the directory, org host and dq that read the marker are live in that environment: older ones read hard as soft.

A car changes hands with one of two operations, built in `@dimo-network/transactions/accounts/core` and signed by the head's custody key. `buildCarMove` makes a `dimo_move`: the current era passes to another account of the same owner with no new era (its number, start and history stay; only its commitment changes) and custody rotates to that account's key. `buildCarTransfer` makes a `dimo_transfer`: a sale starts the next era under the buyer's commitment and key, and its only service is the prior-era marker `"dimo_prior_era": {"type": "DimoPriorEraMode", "endpoint": "protected" | "erasable"}`, the seller's choice whether the buyer's later hard delete may also erase the seller's eras (`protected`, the default, keeps them). Both take `{ did, head, prev, rotationKeys, controlCommitment, effectiveAt }`, and `priorEra` for a transfer. A move also takes `log`, the car's operations up to and including `head`: the directory refuses a move to any commitment an operation of the log carried, since an opening of it would verify again (a move back to an era's earlier commitment would revive its old holder's opening and grants), and `buildCarMove` refuses it too (`PolicyError` `commitment_invalid`). Draw a fresh salt for every move; `moveCar` does. Take `effectiveAt` from `custodyChangeAt(now, eraStart)` (`@dimo-network/transactions/accounts`), which keeps it strictly after the current era's start as the directory requires. Before handing custody to a new key, check its holder's acceptance: `custodyAcceptanceText({ car, to, era, kind, commitment })` is the v2 text (`DIMO custody acceptance v2`, then `Car:`, `To:`, `Era:`, `Kind: move|transfer` and `Commitment:` lines; `Era:` names the era the commitment opens, the current era for a move and the next one, current + 1, for a transfer, and verifiers refuse any other number), `signCustodyAcceptance(signer, fields)` signs it with the new custody key (base64url r||s over SHA-256 of the UTF-8 text, as dimocli's v1), and `verifyCustodyAcceptance(fields, custodyDidKey, proof)` checks it. A buyer's grant `summary:read` (in `READ_ABILITIES`) is for a summary of the seller's eras, never their raw data.

`TurnkeyCarCustody` keeps one secp256k1 key per car in the Turnkey wallet named `car-custody`, one Ethereum account per car (account index 1', so never the person's own `m/44'/60'/0'/0/0`) at the next free `m/44'/60'/1'/0/<i>`. The `TurnkeyClient` must be stamped by the owner's own session. Signers use `sha256-text` mode, as sign-in does. `keys()` lists them oldest first; `createKey()` calls on one instance run one at a time. Two wallets with that name are `TurnkeyError` `wallet_ambiguous`.

`moveCar(from, to, car, { clockOffsetMs })` moves a car between two of the owner's accounts, `from` and `to` being each account's cars context (two sessions, two custodies): no new era and no data moves, so the whole history of the era stays readable from `to`. `from` needs scopes `read` and `write` (its opening and grants, and revoking them); `to` needs `read` and `write` (its opening, its grants, and re-issuing them) and its own Turnkey session in `custody`. `from`'s opening must open the current era (`UsageError` `car_unknown` with no opening, `car_not_controlled` when it does not; `DeactivatedError` for a deleted car; `PolicyError` `custody_key_missing`), and nothing is written before that holds. Then `to` creates a custody key and writes its opening `{ controller: to.person, era, salt }` for the same era; its new key signs custody acceptance v2 (kind `move`) over the opening's commitment, which `from` verifies (`PolicyError` `custody_acceptance_invalid`) before signing the `dimo_move` with its head custody key (effectiveAt from `custodyChangeAt`, `from`'s clock plus `clockOffsetMs`) and submitting it. It then waits for the directory to show the move, since a mirror lags by seconds: it re-reads the log with backoff, for at most 10 seconds. Last, each of `from`'s grants of the car is re-issued by `to` (same grantee, abilities, purpose, clients and `validTo`) and then revoked by `from`; an expired grant, or one to `to` itself, is only revoked. A grant `shareCar` refuses for good (any `UsageError` but `car_not_controlled`: `car_deleted` once `to` deleted the car, or `client_is_grantee` for a grant written elsewhere whose clients include its grantee) is revoked without a re-issue and listed in `dropped`, and the other grants go on; tell the person which apps lost access. Sale-summary grants (`SALE_SUMMARY_PURPOSE`) stay on `from`, neither re-issued nor revoked: each belongs to a sale `from` made. It returns `{ car, era, reissued, revoked, dropped }`, where each `dropped` entry is `{ uri, to, abilities, code, message }` (`uri` the revoked grant's, `code` and `message` `shareCar`'s refusal). Apps don't find a re-issued grant by exchanging without a grant URI: after a move their old grant URI answers `revoked`, and an app lists its grants again through the org host's `GET /me/delegations?vehicle=<car>` and exchanges with the re-issued grant's URI. Once the move is known to have landed (the submit answered, a lost answer was seen at the head, or a re-run found the move), any later failure is `CarMoveIncompleteError` (`car_move_incomplete`): the car moved (`to` lists it `active`, `from` lists it `moved`), but the grants were not all carried over. It carries `car`, `from`, `to`, `era`, `reissued`, `revoked` and `dropped` so far, `remaining` (how many of `from`'s grants of the car are not revoked yet, or `null` when it stopped before listing them because the directory did not show the move within the wait) and `cause`. Show "moved; app access is still being carried over" and call `moveCar` again with both contexts while both sessions are live. After any failure, call it again: once the log shows the move to `to`'s opening it only finishes the grants, signing nothing, and a grant `to` already holds with the same terms (grantee, car, abilities, purpose, clients and `validTo`) is not re-issued, so nothing is duplicated or left unrevoked; grants that differ in any term are each re-issued, so no app loses access. A retry before the move landed keeps `to`'s opening (and makes `to` a new custody key each time). `from` and `to` must be different people (`UsageError` `self_move`). A re-issued grant covers the moved era only: a grant of `from`'s that also covered eras `from` keeps (eras before its own revoke_since, or before it sold the car and bought it back) is revoked all the same, so the app loses that earlier history. Grants `listShares` can't decode are neither re-issued nor revoked: they stop verifying once the car moves, and verify again if it moves back.

A sale (or any transfer to someone else) takes three steps on two devices, passing two short codes (base64url JSON with `v: 1`; a malformed one is `UsageError` `transfer_code_invalid`). It starts a new era for the buyer, who never reads the seller's raw data but gets a summary grant. (1) The seller's `startTransfer(ctx, car)` checks the seller controls the car (the errors `moveCar` throws for `from`), revokes the summary grants that earlier sale attempts in this era left behind (see below), and returns `{ car, era }`, the current era; `encodeTransferStart` makes the code. (2) The buyer's `acceptTransfer(ctx, decodeTransferStart(code))` reads the car's log, creates a custody key, writes the buyer's opening for `era + 1` (so the car lists `incoming` until the sale lands) and signs custody acceptance v2 (kind `transfer`) over its commitment; it returns `{ car, to, era, custodyKey, commitment, proof }`, which `encodeTransferAcceptance` makes into the code. Before writing, it refuses a deleted car (`DeactivatedError`), the person's own car (`UsageError` `self_transfer`) and a code whose era is no longer the current one (`transfer_stale`: ask for a new code). Called again before the sale, it keeps the opening. (3) The seller's `sellCar(ctx, car, decodeTransferAcceptance(code), { erasable, clockOffsetMs })` refuses an acceptance naming another car than `car` (`UsageError` `transfer_car_mismatch`, before any request), checks control, verifies the acceptance for exactly this car, buyer, commitment, kind `transfer` and the current era plus one (`PolicyError` `custody_acceptance_invalid`), resolves the buyer's DID (one the directory doesn't hold, or holds deactivated, is `UsageError` `buyer_unavailable`, as dimocli refuses such a `--to`: a car sold to a deleted account would land under a custody key nobody holds), then revokes those leftovers to anyone but this buyer and grants the buyer `summary:read` on the car (purpose `SALE_SUMMARY_PURPOSE`, `"sale-summary"`, open-ended, made while the car is still the seller's, so after the sale it covers the seller's eras), signs the `dimo_transfer` (custody to the buyer's key, the prior-era marker from `erasable`: `false` writes `protected`, `true` writes `erasable`; its effectiveAt read after the grant, so a slow org host or a sign-in prompt cannot make it stale) and submits it. It returns `{ car, era, summaryGrant, priorEra }`: `era` is the buyer's first era, and `summaryGrant` is the grant's URI, which the buyer (and the summary job) passes to the exchange, since an exchange without a grant URI covers only the buyer's own eras. `priorEra` (`"protected"` or `"erasable"`) is the choice the landed transfer records (no marker reads as `protected`). It can differ from this call's `erasable`: when an earlier call's sale landed with the other choice and its answer was lost, a re-run returns that sale, with its choice, and never throws for the mismatch. Compare it with what the person chose, and show them the choice that landed. `erasable` must be a boolean (`PolicyError` `prior_era_invalid`). After a failed submit it re-reads the log once, and a log that shows this sale counts as sold (a lost answer, or an earlier call's transfer to the same opening). The summary grant is revoked and the error rethrown only for a refusal that proves the sale did not land: the directory's 400s that follow its prev check (`invalid signature: ...`, or `invalid transition: ...` such as a stale effectiveAt), its 422 for a full log, its deactivated 400 when the re-read ends in the tombstone (that log is final), or a `HeadMovedError` when the re-read log has moved past the head the transfer was signed against. If that revoke fails too, the error is `SummaryGrantNotRevokedError` (`cause` is the refusal, `summaryGrant` the grant's URI to revoke, `revokeError` the failure). Any other failure is an unknown outcome, and the grant stays: a network error, a 5xx or any other status (a proxy's 408, say), a 400 the directory answers before prev (a deactivated head on a re-read that may lag, the operation's form), or a `HeadMovedError` whose re-read still ends at that head (a lagging read). Calling `sellCar` again finishes: once the log shows a transfer to the acceptance's commitment (so any acceptance of the same buyer's opening, whatever its custody key) it returns that sale, signing and resolving nothing, with `summaryGrant` `null` when the seller's grant to the buyer is gone since; before that it reuses the grant. Leftovers are the seller's `SALE_SUMMARY_PURPOSE` grants of the car issued in the current era: an attempt that did not land leaves one, because a landed sale ends the seller's control. A grant from an earlier era belongs to a landed sale (the seller sold the car and bought it back), and its buyer keeps it. Both `startTransfer` and `sellCar` revoke leftovers before anything else (so both need scope `write`); a failed revoke throws its error, and nothing is granted or signed. The buyer's `claimCar(ctx, car)` resolves with the car's entry (`active`) once the log shows the buyer's opening opens the current era, throws `UsageError` `not_yet` until then (poll it), and refuses for good with `DeactivatedError` (the seller deleted the car) or `car_not_controlled` (the seller sold to someone else; also for a car the person moved away, which `listCars` lists `moved`). The seller's own car lists `sold` after the sale.

`shareCar` (scope `write`) grants read access to one car. It checks its input first and throws `UsageError` before any request for: a `to`, `vehicle` or client that is not a DID (`did_invalid`); a `to` that is the person's own DID (`self_share`); `clients` that include `to` (`client_is_grantee`: the grantee is the caller when it exchanges the grant, and dauth refuses a client assertion naming the caller, so leave `clients` out when the app itself is the grantee); no abilities (`abilities_empty`) or one outside `READ_ABILITIES`, such as `command:lock` (`ability_not_grantable`); a `validTo` that is not a valid Date after now, or an empty `purpose` (`validity_invalid`). Repeated abilities are sent once, in first-seen order. Validity starts a minute before now, the purpose defaults to `"login"`, and `clients` limits the grant to those apps. A `did:dimo` vehicle the directory shows deactivated is refused (`car_deleted`) before the write. `pending` is true when the host parked the write for approval. `revokeShare` deletes a grant by its URI and refuses another repository's (`uri_foreign`) or another collection's (`uri_invalid`) before any request. `listShares` (scope `read`) decodes the grants and skips records it cannot represent (written by another client), so `moveCar` neither re-issues nor revokes those: they stop verifying once the car moves. `carAccess` (scope `read`) lists who may reach a car now, as the org host computes it.

## App DIDs and sign-in codes

A third-party app is its own `did:dimo` DID and publishes its name and redirect URIs in its own document: the service `dimo_app` (type `DimoApp`, endpoint the name) and `dimo_redirect_1` to `dimo_redirect_10` (type `DimoRedirectUri`, endpoint a URI). Login With DIMO reads them, checks the request's redirect URI against them exactly, and shows the name.

```ts
import { appProfile, buildAppGenesis, buildAppUpdate, assertAppDid } from "@dimo-network/transactions/accounts/core";

const genesis = buildAppGenesis({
  rotationKeys: [rootKey],
  verificationMethods: { signing: signingKey }, // #signing signs /exchange client assertions
  name: "Fleet Example",
  redirectUris: ["https://fleet.example/cb", "http://localhost:8787/cb"],
});
// Later: replace the name or the URIs; every other key and service is kept and prev is the head's cid.
const update = buildAppUpdate(await directory.head(appDid), { redirectUris: ["https://fleet.example/cb"] });
// The same call gives an existing plain DID (no services, no #wallet or #dimo_org, not a car) its first profile.
const first = buildAppUpdate(await directory.head(plainDid), { name: "Fleet Example", redirectUris });

const doc = await directory.resolve(appDid);
const profile = doc && appProfile(doc); // { name, redirectUris } | null
```

The rules are did-directory's (`pkg/app`), which refuses any operation that breaks them, and the SDK applies the same ones when building and reading. `validateAppName` and `validateRedirectUri` return why a value is refused, or null. A name is 1 to 64 code points of valid UTF-8, with no leading or trailing whitespace and no character of category Cc, Cf (bidi overrides and zero-width characters among them), Zl or Zp. It has at least one letter (L*) or number (N*), doesn't start with a combining mark (M\*), has at most 4 marks in a row, and has none of the blank fillers U+115F, U+1160, U+3164, U+FFA0 and U+2800. A redirect URI is at most 512 bytes of printable ASCII (write non-ASCII escaped), starts with the lower-case `https://`, or `http://` when the hostname is exactly `localhost`, `127.0.0.1` or `::1` (`[::1]`), and has a host, no userinfo and no `#`. It is compared as written; nothing is normalized. The service ids and types go both ways (`DimoApp` only as `dimo_app`, `DimoRedirectUri` only as `dimo_redirect_1` to `_10`), redirects are distinct, a redirect needs `dimo_app`, and a car DID carries none of them. `appProfile` returns null when the DID has no `dimo_app` and throws `InvalidAppProfileError` when the profile is there but breaks a rule. Person and org DIDs can't publish these services; `assertPersonDid` and `assertOrgDid` refuse them as before.

Signing a person in to an app uses a sign-in code: a dauth `/signin` challenge for audience `[app]` and scope `read`, bound to the app's own DPoP key. The app's backend makes a fresh DPoP key per attempt and sends its thumbprint (`jkt`) in the login URL. The login, after the person signs in, calls `appSignInCode` and returns the code to the app:

```ts
// In the login: the person's #wallet signs the challenge.
const code = await appSignInCode({ dauthUrl, did: personDid, signer: wallet, fragment: "wallet", app: appDid, jkt });

// On the app's backend, with the key whose thumbprint was jkt:
const { did, token, expiresAt, scope } = await redeemSignInCode({ dauthUrl, code, dpopKey, app: appDid });
```

The code is base64url (no padding) of the UTF-8 JSON `{"nonce","signature","key"}`, exactly the body of `/signin/token`, so it carries no token. Only the holder of the app's DPoP key can redeem it, once, within the challenge's 5 minutes. `redeemSignInCode` posts it with a DPoP proof (made once more on dauth's clock, from its Date header, when dauth refuses a proof from a clock 5 s or more off) and checks that the token's `aud` contains the app, `cnf.jkt` is the key's thumbprint and `sub` is a `did:dimo` DID; the token comes straight from dauth over TLS, so its signature is not checked. It throws `InvalidSignInCodeError` for a malformed code (before any request), `SigninError` when dauth refuses (`invalid_grant` for a used or expired code, `invalid_dpop_proof` for another key) and `SignInTokenError` (`audience_mismatch`, `key_mismatch`, `subject_invalid`, `token_malformed`) when the token is not this app's. dauth accepts an app DID as an audience only once it serves that change (an app DID with a `dimo_app` profile, alone, with scope `read`); before then `appSignInCode` gets `SigninError` `invalid_request`.

## Persisting keys and the session (browsers)

`WebCryptoP256Signer` and the DPoP key are WebCrypto pairs whose private key is non-extractable. IndexedDB stores `CryptoKey` objects as they are (structured clone) without ever exposing the private key, so persist the pair, not key material:

```ts
import {
  WebCryptoP256Signer,
  dpopKeyFromKeyPair,
  type Session,
  type WebCryptoDpopKey,
} from "@dimo-network/transactions/accounts";

// Save (idb-keyval shown; any IndexedDB wrapper works).
await set("device-key", device.keyPair);
await set("session", {
  did: session.did,
  token: session.token,
  expiresAt: session.expiresAt.toISOString(),
  scopes: session.scopes,
  clockOffsetMs: session.clockOffsetMs,
  dpopKeyPair: (session.dpopKey as WebCryptoDpopKey).keyPair,
});

// Restore after a reload.
const device = await WebCryptoP256Signer.fromKeyPair(await get("device-key"));
const s = await get("session");
const session: Session = {
  did: s.did,
  token: s.token,
  expiresAt: new Date(s.expiresAt),
  scopes: s.scopes,
  clockOffsetMs: s.clockOffsetMs,
  dpopKey: await dpopKeyFromKeyPair(s.dpopKeyPair),
};
if (session.expiresAt.getTime() <= Date.now()) {
  // sign in again with `device`; the DPoP pair can be reused
}
```

The token is bound to the DPoP key's thumbprint (`cnf.jkt`), so a restored token only works with the same pair. `clockOffsetMs` is set when the device clock was 5 s or more off dauth's at sign-in (measured from the challenge's `Issued At`, read only when it is strict RFC 3339; more than 24 h off is `ClockSkewError`, thrown before anything is signed): every DPoP proof for the session adds it to the device clock, so a phone whose clock runs minutes fast or slow still passes the servers' `iat` window. Keep it with the token. localStorage cannot hold a `CryptoKey`; do not export the private key to make it fit. React Native apps implement `Signer` and `DpopKey` over the platform keystore instead.

## Before publishing

0.11.0 adds the phone calls and `MeResponse.phone`. `phone` is required in the type, so a `MeResponse` built by hand (a test's, say) now needs `phone: null`. It holds the person's phone number, so an app that logs `/me` answers must stop. Nothing else needs a newer accounts service: against one without the phone routes the phone calls fail with `AccountsError` `unknown_error` (404), and everything else works as before.

0.7.0 changes the email-code contract (breaking): `requestEmailCode` needs `encryptionTarget` in the answer, `loginWithEmail` and a code signup call `POST /api/v2/email-codes/verify`, and both read `session` instead of `credentialBundle`. Publish it only after the accounts service with those routes (Turnkey's `INIT_OTP_V3`, `VERIFY_OTP_V2` and `OTP_LOGIN_V2`) is deployed to every environment the release targets, dev included. Against an older accounts every code login and code signup fails: `requestEmailCode` with `AccountsError` `invalid_response` (no `encryptionTarget`), and `/email-codes/verify` doesn't exist there.

Earlier: publish this SDK only after the accounts service whose `POST /api/v2/login/email` answers `emailVerified` and `otherCredentials` is deployed to every environment the release targets, dev included. `loginWithEmail` refuses an answer without both booleans (`AccountsError` `invalid_response`), so against an older accounts every email login fails. The same release also relies on that accounts for a wallet-only `PUT /api/v2/me/did` (`claimDid` adds `#signing` only after the link) for signup's 409 `link_required`, and for `PUT /api/v2/me/did`'s 409 `remove_phone_first`.

## Scripts

`npm run build` (tsc for the main entry, then tsup for `dist/accounts`, then `check:dist`), `npm test` (vitest; the accounts tests are in `test/accounts`), `npm run typecheck` (`tsconfig.json`, then `tsconfig.accounts.json` for `src/accounts`, `test/accounts` and `e2e/accounts`).
`npm run lint:accounts` runs ESLint (eslintrc mode, `.eslintrc.cjs`) over `src/accounts`, `test/accounts` and `e2e/accounts` only, with prettier following `.prettierrc`; it enforces the import guards (`src/accounts/core` loads no signer, chain or fetch code; `src/accounts/auth` and `src/accounts/directory` load no smart-account, passkey or Turnkey code). The whole-repo `npm run lint` is unchanged and does not run under ESLint 9 (no flat config).
`npm run check:dist` checks the built output: `dist/accounts/core`, `dist/accounts/auth` and `dist/accounts/directory` (ESM and CJS, with every chunk they load) import no external module; browser bundles of `auth` and `directory` contain no ZeroDev, Turnkey or viem code; and `./accounts` exports the very same values as each of them under both `require` and `import`.
`npm run vectors:sync` copies did-directory's shared vectors (`did-ops`, `control`, `control-state` and `odrl`) from `did-directory/testdata/vectors/` at `origin/main` of a `../node-services` checkout (run `git fetch` there first) into `test/accounts/fixtures/`. `VECTORS_REPO` and `VECTORS_REF` pick another checkout or ref. It stops at the first file it cannot copy and leaves that fixture as it was.
`npm run e2e:accounts` runs the end-to-end suite against dev. It is opt-in and never part of `npm test`; `e2e/accounts/env.example` lists its variables, opt-ins and preconditions.
