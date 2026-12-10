import { settlement } from "znn-typescript-sdk";
import { ZenoCodecError } from "../codec.js";
import { show } from "../format.js";
import { sha3 } from "../derive.js";
import type { ContractMetadata } from "../derive.js";
import { encodeDeployCall } from "../runtime/deployer.js";
import { interfaceEncoderFor } from "../runtime/registry.js";
import type { ContractInterface, Value } from "./types.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export interface PrepareDeployOptions {
    /** The domain's `interfaceEncodings`. When given, the interface's encoding must be in it. */
    interfaceEncodings?: string[];
    /** The domain's `runtimeConfig.max_chunked_payload`. When given, the DEPLOY payload must fit it. */
    maxChunkedPayload?: number;
}

/**
 * Returns the DEPLOY payload to stage as a chunked input to
 * WASM_DEPLOYER: pass it to `settlement.planChunkedInput`, then send
 * `chunkedInputStart` with target `WASM_DEPLOYER`, the chunks, and
 * `chunkedInputFinalize`. The contract id is `contractId` of the
 * finalize's sender and global input index. The start's `plasma_limit`
 * must not exceed the domain's `max_input_gas`. Under
 * `metering_version` 2 it must also cover `DeployGas`, or the deploy
 * ends `OUT_OF_GAS`. Under version 1 every op has `gas_used` 0.
 * Checks, when an interface is given, that its `code_hash` equals
 * `SHA3-256(module)` and that its encoding is one the domain accepts.
 */
export function prepareDeploy(
    module: Uint8Array,
    metadata: ContractMetadata,
    iface?: ContractInterface,
    options: PrepareDeployOptions = {}
): Uint8Array {
    if (module.length === 0) throw new ZenoCodecError("the module is empty");
    if (iface) {
        if (hex(sha3(module)) !== iface.code_hash.toLowerCase()) {
            throw new ZenoCodecError("the interface's code_hash is not SHA3-256 of the module");
        }
        if (options.interfaceEncodings && !options.interfaceEncodings.includes(iface.encoding)) {
            throw new ZenoCodecError(`the domain does not accept the ${show(iface.encoding)} encoding`);
        }
    }
    const payload = encodeDeployCall(metadata, module);
    if (options.maxChunkedPayload !== undefined && payload.length > options.maxChunkedPayload) {
        throw new ZenoCodecError(`the deploy payload is ${show(payload.length)} bytes, above the domain's max_chunked_payload ${show(options.maxChunkedPayload)}`);
    }
    return payload;
}

/**
 * Returns the payload for `settlement.callL2`, after checking
 * `payload <= MaxCallPayload`. It trusts `iface`: it does not check
 * that the file belongs to the contract the call targets.
 * `ContractsProfile.checkInterface` binds a file to its contract.
 */
export function prepareCall(iface: ContractInterface, method: string, args: Value[]): Uint8Array {
    const payload = interfaceEncoderFor(iface.encoding).encodeCall(iface, method, args);
    if (payload.length > settlement.MaxCallPayload) {
        throw new ZenoCodecError(`the payload is ${show(payload.length)} bytes, above MaxCallPayload ${show(settlement.MaxCallPayload)}`);
    }
    return payload;
}
