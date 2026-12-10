import { sha3_256 } from "@noble/hashes/sha3";
import { concat } from "./bytes.js";
import { Hash } from "znn-typescript-sdk";
import { ZenoCodecError, ZenoWriter } from "./codec.js";
import { show } from "./format.js";
import { InputKind } from "./constants.js";

interface Deposit {
    depositAsset: Hash;
    depositAmount: bigint;
}

export type CanonicalInput =
    | ({ kind: typeof InputKind.CALL_L2; targetContract: Hash; plasmaLimit: bigint; payload: Uint8Array } & Deposit)
    | ({ kind: typeof InputKind.DEPOSIT; targetContract: Hash; plasmaLimit: bigint } & Deposit)
    | { kind: typeof InputKind.BUY_STORAGE; contractId: Hash; bytes: bigint }
    | {
          kind: typeof InputKind.CHUNKED_INPUT_FINALIZE;
          targetContract: Hash;
          plasmaLimit: bigint;
          payloadHash: Hash;
          totalSize: bigint;
          chunksHash: Hash;
      };

/**
 * The canonical input encoding of SPEC §27.5:
 * `input_kind || source_account_block_hash || kind-specific tail`.
 * It is the `inputHash` preimage.
 */
export function encodeInput(sourceAccountBlockHash: Hash, input: CanonicalInput): Uint8Array {
    const w = new ZenoWriter().u8(input.kind).bytes32(sourceAccountBlockHash.getBytes());

    switch (input.kind) {
        case InputKind.CALL_L2:
            w.bytes32(input.targetContract.getBytes()).u64(input.plasmaLimit)
                .bytes32(input.depositAsset.getBytes()).u256(input.depositAmount).bytes(input.payload);
            break;
        case InputKind.DEPOSIT:
            w.bytes32(input.targetContract.getBytes()).u64(input.plasmaLimit)
                .bytes32(input.depositAsset.getBytes()).u256(input.depositAmount);
            break;
        case InputKind.BUY_STORAGE:
            w.bytes32(input.contractId.getBytes()).u64(input.bytes);
            break;
        case InputKind.CHUNKED_INPUT_FINALIZE:
            w.bytes32(input.targetContract.getBytes()).u64(input.plasmaLimit)
                .bytes32(input.payloadHash.getBytes()).u64(input.totalSize)
                .bytes32(input.chunksHash.getBytes());
            break;
        default:
            throw new ZenoCodecError(`input kind ${show((input as { kind: unknown }).kind)} has no canonical encoding`);
    }
    return w.finish();
}

/** `inputHash = SHA3-256(canonical input encoding)`. */
export function inputHash(sourceAccountBlockHash: Hash, input: CanonicalInput): Hash {
    return new Hash(Buffer.from(sha3_256(encodeInput(sourceAccountBlockHash, input))));
}

/**
 * The binary Merkle root of SPEC §27.3: leaf `SHA3-256(0x00 || element)`,
 * node `SHA3-256(0x01 || left || right)`, an odd last node promoted
 * unchanged, and `bytes32(0)` for the empty set.
 */
export function merkleRoot(elements: readonly Uint8Array[]): Hash {
    if (elements.length === 0) {
        return new Hash(Buffer.alloc(32));
    }
    let level = elements.map((e) => sha3_256(concat([Uint8Array.of(0x00), e])));
    while (level.length > 1) {
        const next: Uint8Array[] = [];
        for (let i = 0; i < level.length; i += 2) {
            next.push(
                i + 1 < level.length
                    ? sha3_256(concat([Uint8Array.of(0x01), level[i], level[i + 1]]))
                    : level[i]
            );
        }
        level = next;
    }
    return new Hash(Buffer.from(level[0]));
}
