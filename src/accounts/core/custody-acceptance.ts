import { utf8ToBytes } from "@noble/hashes/utils.js";

import type { Signer } from "../signers/types.js";
import { isCommitmentFormat } from "./control.js";
import { DID_RE } from "./encoding.js";
import { PolicyError } from "./errors.js";
import { verifyOpSignature } from "./signature.js";

/** The first line of a custody acceptance: what the signature is for. Not JSON, so never a DID operation. */
export const CUSTODY_ACCEPTANCE_HEADER = "DIMO custody acceptance v2";

/** Which custody change an acceptance is for: a move between the owner's accounts, or a transfer (a sale). */
export type CustodyKind = "move" | "transfer";

/**
 * What a new custody key accepts: `car` handed to `to` (the new controller of record), for era
 * `era` (a move's is the current era, a transfer's the next one: see custodyAcceptanceText), by a
 * `kind` change, under
 * `commitment` (the controlCommitment of the operation that hands it over, which opens with `to`'s
 * opening of `era`).
 */
export type CustodyAcceptanceFields = {
  car: string;
  to: string;
  era: number;
  kind: CustodyKind;
  commitment: string;
};

const invalid = (why: string): never => {
  throw new PolicyError("custody_acceptance_invalid", `custody acceptance: ${why}`);
};

/**
 * The text a new custody key signs to accept a car (v2): the header, then one line each for the
 * car, the new controller, the era (decimal), the kind and the commitment, joined by "\n" with no
 * trailing newline:
 *
 *     DIMO custody acceptance v2
 *     Car: <car DID>
 *     To: <to DID>
 *     Era: <n>
 *     Kind: move|transfer
 *     Commitment: <controlCommitment>
 *
 * Which era the `Era:` line names follows from the kind (design S1), and is the era the
 * commitment opens: a move names the current era, the one it re-commits and keeps; a transfer names
 * the next era, the current one plus one, the one the buyer's opening opens. Every implementation
 * signs that number, and the verifiers refuse any other (dimocli's verifyCustodyProofV2; in the
 * SDK, moveCar and sellCar pass that era to verifyCustodyAcceptance, and acceptTransfer signs the
 * next one). This function and verifyCustodyAcceptance take the era as given: the caller derives it.
 *
 * v1 (dimocli) bound only the car, the controller and the era; v2 also binds the kind and the
 * commitment, so a proof for one change can never carry another. Throws PolicyError
 * `custody_acceptance_invalid` for a car or `to` that is not a did:dimo DID, an era that is not a
 * safe non-negative integer, another kind, or a malformed commitment: no field can add a line.
 */
export function custodyAcceptanceText(f: CustodyAcceptanceFields): string {
  if (typeof f.car !== "string" || !DID_RE.test(f.car)) invalid(`car ${JSON.stringify(f.car)} is not a did:dimo DID`);
  if (typeof f.to !== "string" || !DID_RE.test(f.to)) invalid(`to ${JSON.stringify(f.to)} is not a did:dimo DID`);
  if (!Number.isSafeInteger(f.era) || f.era < 0) invalid(`era ${JSON.stringify(f.era)} is not a non-negative integer`);
  if (f.kind !== "move" && f.kind !== "transfer") invalid(`kind ${JSON.stringify(f.kind)} is not "move" or "transfer"`);
  if (typeof f.commitment !== "string" || !isCommitmentFormat(f.commitment)) {
    invalid("commitment is not sha256: plus 32 bytes of base64url");
  }
  return [
    CUSTODY_ACCEPTANCE_HEADER,
    `Car: ${f.car}`,
    `To: ${f.to}`,
    `Era: ${f.era}`,
    `Kind: ${f.kind}`,
    `Commitment: ${f.commitment}`,
  ].join("\n");
}

/**
 * The new custody key's acceptance proof, signed as v1 is: base64url (no padding) r||s over the
 * SHA-256 of the text's UTF-8 bytes, the form DID operations are signed in (a Turnkey key signs it
 * with sign_raw_payload, PAYLOAD_ENCODING_TEXT_UTF8, HASH_FUNCTION_SHA256). `signer` is the new
 * custody key. Throws as custodyAcceptanceText does, before anything is signed.
 */
export async function signCustodyAcceptance(signer: Signer, f: CustodyAcceptanceFields): Promise<string> {
  return signer.sign(utf8ToBytes(custodyAcceptanceText(f)));
}

/**
 * True when `proof` is `custodyDidKey`'s acceptance of exactly `f`. The key becomes the only one
 * that can ever sign for the car again, so check this before signing the move or transfer that
 * names it: a key nobody holds, or a proof made for another car, controller, era, kind or
 * commitment, stops here. Pass in `f.era` the era the kind names, never the proof's own claim: the
 * current era for a move, the next for a transfer (custodyAcceptanceText). Never throws: fields the
 * text refuses, a malformed key or proof are false.
 */
export async function verifyCustodyAcceptance(
  f: CustodyAcceptanceFields,
  custodyDidKey: string,
  proof: string
): Promise<boolean> {
  let text: string;
  try {
    text = custodyAcceptanceText(f);
  } catch {
    return false;
  }
  return verifyOpSignature(utf8ToBytes(text), proof, custodyDidKey);
}
