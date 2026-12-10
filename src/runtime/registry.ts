import type { Hash } from "znn-typescript-sdk";
import { show } from "../format.js";
import { UnsupportedEncodingError } from "../gateway/errors.js";
import type { ReadResult } from "../gateway/types.js";
import type { ProvenLeaf } from "../gateway/verify.js";
import { zenoSelectorV1 } from "../interface/selector.js";
import type { InterfaceEncoder } from "../interface/types.js";
import { wasmPathDerivation } from "./wasm.js";

/**
 * Knows where a runtime keeps a view's state, so the client can check
 * that each proven path belongs to the request and re-derive the result
 * from the proven values.
 */
export interface PathDerivation {
    runtimeKind: string;
    /**
     * The paths a view proves, in the order its answer lists their
     * proofs, or null for a view that carries no state proof. Throws
     * GatewayVerificationError for parameters it cannot derive from.
     */
    paths(view: string, params: Record<string, unknown>): Hash[] | null;
    /**
     * Returns the result rebuilt from the proven leaves of paths(view,
     * params), in order, after it checks that `read.result` holds
     * exactly the view's keys with the rebuilt values. Called only
     * when paths is not null. Throws GatewayVerificationError
     * otherwise.
     */
    verifyView(view: string, params: Record<string, unknown>, read: ReadResult, leaves: ProvenLeaf[]): unknown;
}

const derivations = new Map<string, PathDerivation>([[wasmPathDerivation.runtimeKind, wasmPathDerivation]]);
const encoders = new Map<string, InterfaceEncoder>([[zenoSelectorV1.encoding, zenoSelectorV1]]);

/** Throws `Error` when its `runtimeKind` already has a derivation. */
export function registerPathDerivation(derivation: PathDerivation): void {
    if (derivations.has(derivation.runtimeKind)) throw new Error(`${show(derivation.runtimeKind)} is already registered`);
    derivations.set(derivation.runtimeKind, derivation);
}

export function pathDerivationFor(runtimeKind: string | null): PathDerivation | undefined {
    return runtimeKind ? derivations.get(runtimeKind) : undefined;
}

/** Throws `Error` when its `encoding` already has an encoder. */
export function registerInterfaceEncoder(encoder: InterfaceEncoder): void {
    if (encoders.has(encoder.encoding)) throw new Error(`${show(encoder.encoding)} is already registered`);
    encoders.set(encoder.encoding, encoder);
}

/** Throws `UnsupportedEncodingError` when no encoder is registered. */
export function interfaceEncoderFor(encoding: string): InterfaceEncoder {
    const encoder = encoders.get(encoding);
    if (!encoder) throw new UnsupportedEncodingError(encoding);
    return encoder;
}

export type { InterfaceEncoder };
