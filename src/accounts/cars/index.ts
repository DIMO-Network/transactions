import type { DirectoryClient } from "../directory/client.js";
import type { OrgHostClient } from "../orghost/client.js";
import type { CarCustody } from "../signers/turnkey-custody.js";
import type { Signer } from "../signers/types.js";

/**
 * What the cars and sharing flows need. `wallet` signs the person's DID updates (it must be a
 * rotation key of the head); `orgHost` carries the person's sessions; `orgHostUrl` is the host
 * the DID names as `dimo_org_host`; `custody` holds one key per car. `now` and `sleep` (how the
 * SDK waits `ms` before reading again; default setTimeout) are for tests.
 */
export type CarsContext = {
  person: string;
  wallet: Signer;
  directory: DirectoryClient;
  orgHost: OrgHostClient;
  orgHostUrl: string;
  custody: CarCustody;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

export { custodyChangeAt } from "./car-log.js";
export { addCar, type CarEntry, type CarState, finishCar, listCars, VEHICLE_CONTROL } from "./cars.js";
export {
  type CarDeleteIncompleteCode,
  CarDeleteIncompleteError,
  type CarDeletePreview,
  type CarDeletion,
  deleteCar,
  type DeleteCarArgs,
  type PendingCarDeletion,
  previewCarDelete,
  resumeCarDelete,
} from "./delete.js";
export { blockingCars, type CarsGateContext } from "./gate.js";
export { type CarMove, CarMoveIncompleteError, type DroppedShare, moveCar, type MoveCarOptions } from "./move.js";
export {
  connectVehicle,
  type ConnectVehicleArgs,
  disconnectVehicle,
  type DisconnectVehicleArgs,
  type NodeStep,
  relayGrantKey,
  VehicleConnectError,
  VehicleDisconnectError,
} from "./node.js";
export { openRepository } from "./repository.js";
export { carAccess, DELEGATION, listShares, revokeShare, shareCar, type ShareCarArgs } from "./sharing.js";
export {
  acceptTransfer,
  type CarSale,
  claimCar,
  decodeTransferAcceptance,
  decodeTransferStart,
  encodeTransferAcceptance,
  encodeTransferStart,
  SALE_SUMMARY_PURPOSE,
  sellCar,
  type SellCarOptions,
  startTransfer,
  SummaryGrantNotRevokedError,
  type TransferAcceptance,
  type TransferStart,
} from "./transfer.js";
