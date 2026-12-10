import { Address, Hash } from "znn-typescript-sdk";
import { ZenoCodecError, ZenoWriter } from "../codec.js";
import { encodeMetadata } from "../derive.js";
import type { ContractMetadata } from "../derive.js";
import { show } from "../format.js";

/** `WASM_DEPLOYER = SHA3-256("ZENON_WASM_L2:deployer")`. It names no contract. */
export const WASM_DEPLOYER: Hash = Hash.parse("b5dc1ed5135bea201d009ababeab2a1c516a27bf5fa4fb06639e35c2f41493c9");

/** A DeployerCall's op. */
export const DeployerOp = { DEPLOY: 0, UPGRADE: 1, TRANSFER_OWNERSHIP: 2 } as const;

const NO_BYTES = new Uint8Array(0);
const NO_CONTRACT = new Uint8Array(32);

/** `op : u8 || contract_id : bytes32 || metadata : Bytes || bytecode : Bytes`. */
function encodeDeployerCall(op: number, contractId: Uint8Array, metadata: Uint8Array, bytecode: Uint8Array): Uint8Array {
    return new ZenoWriter().u8(op).bytes32(contractId).bytes(metadata).bytes(bytecode).finish();
}

function assertBytecode(bytecode: Uint8Array): void {
    if (bytecode.length === 0) throw new ZenoCodecError("the module is empty");
}

/** The DEPLOY payload, sent as a chunked input to WASM_DEPLOYER. */
export function encodeDeployCall(metadata: ContractMetadata, bytecode: Uint8Array): Uint8Array {
    assertBytecode(bytecode);
    return encodeDeployerCall(DeployerOp.DEPLOY, NO_CONTRACT, encodeMetadata(metadata), bytecode);
}

/** The UPGRADE payload, sent as a chunked input to WASM_DEPLOYER by the contract's owner. */
export function encodeUpgradeCall(contractId: Hash, bytecode: Uint8Array): Uint8Array {
    assertBytecode(bytecode);
    return encodeDeployerCall(DeployerOp.UPGRADE, contractId.getBytes(), NO_BYTES, bytecode);
}

/**
 * The TRANSFER_OWNERSHIP payload, sent as a callL2 to WASM_DEPLOYER.
 * The zero address renounces ownership. Throws `ZenoCodecError` when
 * `contractId` is not 32 bytes or `newOwner` is not 20 bytes.
 */
export function encodeTransferOwnershipCall(contractId: Hash, newOwner: Address): Uint8Array {
    const length = newOwner.getBytes().length;
    if (length !== 20) throw new ZenoCodecError(`the new owner is ${show(length)} bytes, not 20`);
    return encodeDeployerCall(DeployerOp.TRANSFER_OWNERSHIP, contractId.getBytes(), newOwner.getBytes(), NO_BYTES);
}
