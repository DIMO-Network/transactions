import type { DirectoryClient } from "../directory/client.js";
import type { OrgHostClient } from "../orghost/client.js";
import type { CarCustody } from "../signers/turnkey-custody.js";
import type { Signer } from "../signers/types.js";

/**
 * What the cars and sharing flows need. `wallet` signs the person's DID updates (it must be a
 * rotation key of the head); `orgHost` carries the person's sessions; `orgHostUrl` is the host
 * the DID names as `dimo_org_host`; `custody` holds one key per car. `now` is for tests.
 */
export type CarsContext = {
  person: string;
  wallet: Signer;
  directory: DirectoryClient;
  orgHost: OrgHostClient;
  orgHostUrl: string;
  custody: CarCustody;
  now?: () => Date;
};

export { addCar, type CarEntry, finishCar, listCars, VEHICLE_CONTROL } from "./cars.js";
export { openRepository } from "./repository.js";
export { carAccess, DELEGATION, listShares, revokeShare, shareCar, type ShareCarArgs } from "./sharing.js";
