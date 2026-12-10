import { sha3_256 } from "@noble/hashes/sha3";
import { Address, Hash, settlement } from "znn-typescript-sdk";
import { ZenoCodecError, ZenoReader } from "./codec.js";
import { show } from "./format.js";
import {
    InputKind,
    MaxBatchInputs,
    MaxChunkData,
    MaxEventDataSize,
    MaxEventsPerExecution,
    MaxExecutionResult,
    MaxOutboxPayloadSize,
    MaxOutboxPerExecution,
    MaxReturnData,
    MaxRuntimeValueCeiling,
    MaxStateProofBytes,
    MaxStateValueSize,
    MaxTopicsPerEvent,
    ReceiptStatus,
    WitnessForm,
} from "./constants.js";
const { ztsFromAssetId } = settlement;

const hash = (bytes: Uint8Array) => new Hash(Buffer.from(bytes));

const BUNDLE_INPUT_KINDS: number[] = Object.values(InputKind);
const EMPTY_LENGTH = 0xffffffff;
const EXECUTION_RESULT_VERSION = 1;
const RECEIPT_VERSION = 1;
// input_kind, source hash, target_contract, plasma_limit, payload_hash,
// total_size, chunks_hash
const CHUNKED_INPUT_SIZE = 145;
// 32 * floor(max_input_gas / 10) + 113 + 32 * (max_outbox_per_execution
// + 1) passes 2^64 at the widest config Settlement admits, where
// max_outbox_per_execution is 255, so the bound saturates there as in
// the executor's codec.
const MAX_WITNESS_VALUE_BYTES = (1n << 64n) - 1n;

export interface Receipt {
    receiptVersion: number;
    inputIndex: bigint;
    inputHash: Hash;
    batchId: bigint;
    contractId: Hash;
    codeHash: Hash;
    status: number;
    gasUsed: bigint;
    abortCode: number;
    stateDiffHash: Hash;
    returnHash: Hash;
    eventRoot: Hash;
    eventCount: number;
    outboxRoot: Hash;
    outboxCount: number;
}

/** SPEC §27.7. */
export function decodeReceipt(data: Uint8Array): Receipt {
    const r = new ZenoReader(data);
    const receiptVersion = r.u16();
    if (receiptVersion !== RECEIPT_VERSION) {
        throw new ZenoCodecError(`unknown Receipt version ${show(receiptVersion)}`);
    }
    const receipt: Receipt = {
        receiptVersion,
        inputIndex: r.u64(),
        inputHash: hash(r.bytes32()),
        batchId: r.u64(),
        contractId: hash(r.bytes32()),
        codeHash: hash(r.bytes32()),
        status: r.u8(),
        gasUsed: r.u64(),
        abortCode: r.i32(),
        stateDiffHash: hash(r.bytes32()),
        returnHash: hash(r.bytes32()),
        eventRoot: hash(r.bytes32()),
        eventCount: r.u32(),
        outboxRoot: hash(r.bytes32()),
        outboxCount: r.u32(),
    };
    if (receipt.status > ReceiptStatus.STORAGE_QUOTA_EXCEEDED) {
        throw new ZenoCodecError(`receipt status ${show(receipt.status)} is not 0 to 8`);
    }
    r.end();
    return receipt;
}

export interface StateDiffEntry {
    key: Hash;
    /** `null` is the `EMPTY` deletion sentinel. */
    value: Uint8Array | null;
}

export interface ZenoEvent {
    contractId: Hash;
    inputIndex: bigint;
    eventIndex: number;
    topics: Hash[];
    data: Uint8Array;
}

export const OutboxKind = { L2_DELIVERY: 0, L1_WITHDRAWAL: 1, L1_BURN: 2 } as const;

export type OutboxMessage =
    | {
          kind: typeof OutboxKind.L2_DELIVERY;
          sourceContract: Hash;
          inputIndex: bigint;
          outboxIndex: number;
          targetContract: Hash;
          payload: Uint8Array;
      }
    | {
          kind: typeof OutboxKind.L1_WITHDRAWAL;
          sourceContract: Hash;
          inputIndex: bigint;
          outboxIndex: number;
          recipient: Address;
          assetId: Hash;
          amount: bigint;
          payload: Uint8Array;
      }
    | {
          kind: typeof OutboxKind.L1_BURN;
          sourceContract: Hash;
          inputIndex: bigint;
          outboxIndex: number;
          assetId: Hash;
          amount: bigint;
          payload: Uint8Array;
      };

function readOutboxMessage(r: ZenoReader): OutboxMessage {
    const sourceContract = hash(r.bytes32());
    const inputIndex = r.u64();
    const outboxIndex = r.u32();
    const kind = r.u8();

    if (kind === OutboxKind.L2_DELIVERY) {
        const targetContract = hash(r.bytes32());
        const payload = r.bytes(MaxOutboxPayloadSize);
        return { kind, sourceContract, inputIndex, outboxIndex, targetContract, payload };
    }
    if (kind === OutboxKind.L1_WITHDRAWAL) {
        const recipient = Address.fromCore(r.address());
        const assetId = hash(r.bytes32());
        try {
            ztsFromAssetId(assetId);
        } catch {
            throw new ZenoCodecError("non-canonical AssetID");
        }
        const amount = r.u256();
        const payload = r.bytes(MaxOutboxPayloadSize);
        if (payload.length !== 0) {
            throw new ZenoCodecError("an L1 withdrawal must carry an empty payload");
        }
        return { kind, sourceContract, inputIndex, outboxIndex, recipient, assetId, amount, payload };
    }
    if (kind === OutboxKind.L1_BURN) {
        const assetId = hash(r.bytes32());
        try {
            ztsFromAssetId(assetId);
        } catch {
            throw new ZenoCodecError("non-canonical AssetID");
        }
        const amount = r.u256();
        if (r.u32() !== 0) {
            throw new ZenoCodecError("an L1 burn must carry an empty payload");
        }
        const payload = new Uint8Array(0);
        return { kind, sourceContract, inputIndex, outboxIndex, assetId, amount, payload };
    }
    throw new ZenoCodecError(`invalid outbox kind ${show(kind)}`);
}

/** SPEC §27.4. */
export function decodeOutboxMessage(data: Uint8Array): OutboxMessage {
    const r = new ZenoReader(data);
    const message = readOutboxMessage(r);
    r.end();
    return message;
}

function readStateDiffEntry(r: ZenoReader): StateDiffEntry {
    const key = hash(r.bytes32());
    const length = r.u32();
    if (length === EMPTY_LENGTH) {
        return { key, value: null };
    }
    if (length > MaxStateValueSize) {
        throw new ZenoCodecError(`state value length ${show(length)} exceeds ${show(MaxStateValueSize)}`);
    }
    return { key, value: r.fixed(length) };
}

function readEvent(r: ZenoReader): ZenoEvent {
    return {
        contractId: hash(r.bytes32()),
        inputIndex: r.u64(),
        eventIndex: r.u32(),
        topics: r.list((x) => hash(x.bytes32()), MaxTopicsPerEvent),
        data: r.bytes(MaxEventDataSize),
    };
}

/** Decodes one canonical event. Rejects trailing bytes. */
export function decodeEvent(data: Uint8Array): ZenoEvent {
    const r = new ZenoReader(data);
    const event = readEvent(r);
    r.end();
    return event;
}

export interface ExecutionResult {
    executionResultVersion: number;
    globalInputIndex: bigint;
    preStateRoot: Hash;
    postStateRoot: Hash;
    stateDiff: StateDiffEntry[];
    events: ZenoEvent[];
    outbox: OutboxMessage[];
    returnData: Uint8Array;
    claimedDeposit: bigint;
}

/**
 * SPEC §27.1a. Rejects trailing bytes, an unknown version, an unsorted
 * or duplicated `StateDiff`, an event or outbox index that is not its
 * position, an inputIndex that is not the globalInputIndex, and
 * out-of-bounds lists.
 */
export function decodeExecutionResult(data: Uint8Array): ExecutionResult {
    if (data.length > MaxExecutionResult) {
        throw new ZenoCodecError(`ExecutionResult exceeds ${show(MaxExecutionResult)} bytes`);
    }
    const r = new ZenoReader(data);
    const executionResultVersion = r.u16();
    if (executionResultVersion !== EXECUTION_RESULT_VERSION) {
        throw new ZenoCodecError(`unknown ExecutionResult version ${show(executionResultVersion)}`);
    }
    const globalInputIndex = r.u64();
    const preStateRoot = hash(r.bytes32());
    const postStateRoot = hash(r.bytes32());
    const stateDiff = r.list(readStateDiffEntry);
    const events = r.list(readEvent, MaxEventsPerExecution);
    const outbox = r.list(readOutboxMessage, MaxOutboxPerExecution + 1);
    const returnData = r.bytes(MaxReturnData);
    const claimedDeposit = r.u256();
    r.end();

    for (let i = 1; i < stateDiff.length; i++) {
        if (Buffer.compare(stateDiff[i - 1].key.getBytes(), stateDiff[i].key.getBytes()) >= 0) {
            throw new ZenoCodecError("StateDiff keys must be strictly ascending");
        }
    }

    events.forEach((e, i) => {
        if (e.eventIndex !== i) {
            throw new ZenoCodecError(`event ${show(i)} has eventIndex ${show(e.eventIndex)}`);
        }
        if (e.inputIndex !== globalInputIndex) {
            throw new ZenoCodecError(`event ${show(i)} has inputIndex ${show(e.inputIndex)}, not the globalInputIndex ${show(globalInputIndex)}`);
        }
    });
    outbox.forEach((m, i) => {
        if (m.outboxIndex !== i) {
            throw new ZenoCodecError(`outbox message ${show(i)} has outboxIndex ${show(m.outboxIndex)}`);
        }
        if (m.inputIndex !== globalInputIndex) {
            throw new ZenoCodecError(`outbox message ${show(i)} has inputIndex ${show(m.inputIndex)}, not the globalInputIndex ${show(globalInputIndex)}`);
        }
    });

    return {
        executionResultVersion,
        globalInputIndex,
        preStateRoot,
        postStateRoot,
        stateDiff,
        events,
        outbox,
        returnData,
        claimedDeposit,
    };
}

/** One SMT witness of a bundle record, in its execution's form. */
export type WitnessEntry =
    | { key: Hash; form: typeof WitnessForm.ABSENT; proof: Uint8Array }
    | { key: Hash; form: typeof WitnessForm.VALUE; value: Uint8Array; proof: Uint8Array }
    | { key: Hash; form: typeof WitnessForm.LENGTH_AND_HASH; valueLen: number; valueHash: Hash; proof: Uint8Array };

/** One input's record in a DA bundle (SPEC §20). */
export interface BundleRecord {
    globalInputIndex: bigint;
    inputData: Uint8Array;
    witnesses: WitnessEntry[];
    executionResult: Uint8Array;
    /**
     * The assembled payload of a kind-8 record. It matches the input's
     * chunks_hash; it hashes to payload_hash only when the receipt is
     * not VALIDATION_FAILED, and decodeBundle checks that only for a
     * record whose status the caller gave. Null for every other kind.
     */
    chunkData: Uint8Array | null;
}

/**
 * SHA3-256 over the concatenated SHA3-256 of each MaxChunkData piece of
 * the payload. An empty payload has no piece, so its hash is the
 * SHA3-256 of nothing.
 */
function chunksHash(payload: Uint8Array): Uint8Array {
    const pieces: Uint8Array[] = [];
    for (let i = 0; i < payload.length; i += MaxChunkData) {
        pieces.push(sha3_256(payload.subarray(i, i + MaxChunkData)));
    }
    return sha3_256(Buffer.concat(pieces));
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/**
 * The trailing chunk field of a bundle record: a kind-8 record's
 * assembled payload, which is exactly the input's total_size bytes,
 * bounded by MaxRuntimeValueCeiling and matching the input's
 * chunks_hash. When status is defined and is not VALIDATION_FAILED, the
 * payload also hashes to payload_hash. Null for every other kind.
 */
function readChunkData(r: ZenoReader, inputData: Uint8Array, status: number | undefined): Uint8Array | null {
    if (inputData[0] !== InputKind.CHUNKED_INPUT_FINALIZE) return null;
    if (inputData.length !== CHUNKED_INPUT_SIZE) {
        throw new ZenoCodecError(
            `a kind-8 record's input data is ${show(inputData.length)} bytes, not ${show(CHUNKED_INPUT_SIZE)}`,
        );
    }
    const totalSize = new ZenoReader(inputData.subarray(105)).u64();
    const data = r.bytes(Math.min(Number(totalSize), MaxRuntimeValueCeiling));
    if (BigInt(data.length) !== totalSize) {
        throw new ZenoCodecError(
            `a kind-8 record's chunk data is ${show(data.length)} bytes, not its total_size ${show(totalSize)}`,
        );
    }
    if (!sameBytes(chunksHash(data), inputData.subarray(113, 145))) {
        throw new ZenoCodecError("a kind-8 record's chunk data does not match its chunks_hash");
    }
    if (
        status !== undefined &&
        status !== ReceiptStatus.VALIDATION_FAILED &&
        !sameBytes(sha3_256(data), inputData.subarray(73, 105))
    ) {
        throw new ZenoCodecError("a kind-8 record's chunk data does not hash to its payload_hash");
    }
    return data;
}

/**
 * Reads a value or valueLen length prefix. A prefix above the ceiling
 * is refused before any byte after it is read.
 */
function readValueLength(r: ZenoReader, what: string): number {
    const length = r.u32();
    if (length > MaxRuntimeValueCeiling) {
        throw new ZenoCodecError(`${what} ${show(length)} exceeds ${show(MaxRuntimeValueCeiling)}`);
    }
    return length;
}

function readWitness(r: ZenoReader, total: { bytes: number }): WitnessEntry {
    const key = hash(r.bytes32());
    const form = r.u8();
    switch (form) {
        case WitnessForm.ABSENT:
            return { key, form, proof: r.bytes(MaxStateProofBytes) };
        case WitnessForm.VALUE: {
            const length = readValueLength(r, "witness value length");
            if (BigInt(total.bytes + length) > MAX_WITNESS_VALUE_BYTES) {
                throw new ZenoCodecError(`witness values of a record exceed ${show(MAX_WITNESS_VALUE_BYTES)} bytes`);
            }
            const value = r.fixed(length);
            total.bytes += length;
            return { key, form, value, proof: r.bytes(MaxStateProofBytes) };
        }
        case WitnessForm.LENGTH_AND_HASH: {
            const valueLen = readValueLength(r, "witness value length");
            const valueHash = hash(r.bytes32());
            return { key, form, valueLen, valueHash, proof: r.bytes(MaxStateProofBytes) };
        }
        default:
            throw new ZenoCodecError(`witness form ${show(form)} is not 0, 1 or 2`);
    }
}

/**
 * Rejects records not strictly ascending by globalInputIndex,
 * witnesses not strictly ascending by key, more than MaxBatchInputs
 * records, and any witness value, proof, execution result or chunk
 * data above the widest bound Settlement admits. It does not bound
 * inputData or the witness count: the bundle's size limits them, and
 * the widest config admits a count above what a u32 holds. Leaves each
 * executionResult encoded.
 *
 * statuses maps a record's globalInputIndex to its receipt status, for
 * example from the batch's receipt sidecar. A kind-8 record's chunk
 * data is always checked against chunks_hash; it is checked against
 * payload_hash only when statuses gives the record a status other
 * than VALIDATION_FAILED.
 */
export function decodeBundle(data: Uint8Array, statuses?: ReadonlyMap<bigint, number>): BundleRecord[] {
    const r = new ZenoReader(data);
    const records: BundleRecord[] = [];
    while (r.remaining > 0) {
        if (records.length >= MaxBatchInputs) {
            throw new ZenoCodecError(`a bundle holds more than ${show(MaxBatchInputs)} records`);
        }
        const globalInputIndex = r.u64();
        const inputData = r.bytes();
        if (inputData.length === 0) {
            throw new ZenoCodecError("a bundle record's input data is empty");
        }
        if (!BUNDLE_INPUT_KINDS.includes(inputData[0])) {
            throw new ZenoCodecError(`a bundle record's input kind ${show(inputData[0])} is not 0, 1, 7 or 8`);
        }
        const total = { bytes: 0 };
        const witnesses = r.list((x) => readWitness(x, total));
        for (let i = 1; i < witnesses.length; i++) {
            if (Buffer.compare(witnesses[i - 1].key.getBytes(), witnesses[i].key.getBytes()) >= 0) {
                throw new ZenoCodecError("bundle witness keys must be strictly ascending");
            }
        }
        const executionResult = r.bytes(MaxRuntimeValueCeiling);
        const chunkData = readChunkData(r, inputData, statuses?.get(globalInputIndex));
        if (records.length > 0 && globalInputIndex <= records[records.length - 1].globalInputIndex) {
            throw new ZenoCodecError("bundle records must be strictly ascending by globalInputIndex");
        }
        records.push({ globalInputIndex, inputData, witnesses, executionResult, chunkData });
    }
    return records;
}

export interface DeployReturnData {
    codeHash: Hash;
    /** The post-instrumentation `CodeHash`. */
    executableCodeHash: Hash;
}

/** `ReturnData` of a successful `WASM_DEPLOYER` `DEPLOY`: `code_hash || CodeHash`. */
export function decodeDeployReturnData(data: Uint8Array): DeployReturnData {
    const r = new ZenoReader(data);
    const codeHash = hash(r.bytes32());
    const executableCodeHash = hash(r.bytes32());
    r.end();
    return { codeHash, executableCodeHash };
}

export interface UpgradeReturnData {
    oldCodeHash: Hash;
    newCodeHash: Hash;
}

/** `ReturnData` of a successful `WASM_DEPLOYER` `UPGRADE`: `oldCodeHash || newCodeHash`. */
export function decodeUpgradeReturnData(data: Uint8Array): UpgradeReturnData {
    const r = new ZenoReader(data);
    const oldCodeHash = hash(r.bytes32());
    const newCodeHash = hash(r.bytes32());
    r.end();
    return { oldCodeHash, newCodeHash };
}

export interface RevertData {
    abortCode: number;
    /** Raw revert data; the contract's interface decodes its fields. */
    data: Uint8Array;
}

/** The revert data of a `REVERT` receipt is the receipt's `ReturnData` (SPEC §15). */
export function decodeRevertData(abortCode: number, returnData: Uint8Array): RevertData {
    if (returnData.length > MaxReturnData) {
        throw new ZenoCodecError(`revert data exceeds ${show(MaxReturnData)} bytes`);
    }
    return { abortCode, data: Uint8Array.from(returnData) };
}

