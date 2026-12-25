import { Address, BlockTypeEnum, Hash, SETTLEMENT_ADDRESS, SettlementContract, TokenStandard, settlement, state } from "znn-typescript-sdk";
import { U64_MAX, ZenoCodecError, ZenoReader, ZenoWriter } from "../codec.js";
import { InputKind, MaxBatchInputs, MaxRuntimeValueCeiling, MaxStateProofBytes, ReceiptSize, ReceiptStatus } from "../constants.js";
import { OutboxKind, decodeEvent, decodeOutboxMessage, decodeReceipt } from "../decode.js";
import type { Receipt, ZenoEvent } from "../decode.js";
import { hexToBytes } from "../bytes.js";
import { sha3 } from "../derive.js";
import { bounded, show } from "../format.js";
import { encodeInput, merkleRoot } from "../input.js";
import type { CanonicalInput } from "../input.js";
import { GatewayVerificationError, NotFoundError, StaleAnswerError, UnknownDomainError } from "./errors.js";
import { encodeTag } from "./tag.js";
import { DECIMAL } from "./wire.js";
import type { GatewayClient } from "./client.js";
import type { SettlementSource } from "./l1.js";
import type { Batch, BundleAnswer, EventJson, EventFilter, Hex, InputFilter, ListFilter, OutboxFilter, Page, Unverified, OutboxJson, OutboxProofReply, PathProof, ReadResult, ReceiptProofResult, ReceiptResult, Tag, TagName } from "./types.js";

/**
 * What Settlement records about one batch. `SettlementBatchRead` from
 * znn-typescript-sdk satisfies it.
 */
export interface SettlementBatchEntry {
    preStateRoot: Hash;
    postStateRoot: Hash;
    receiptRoot: Hash;
    outboxRoot: Hash;
    daHash: Hash;
    /** The height from which Settlement holds the batch finalized. */
    finalizeAtHeight: bigint;
}

/** An entry as read at a height, its finality derived there. */
export type FoundEntry = SettlementBatchEntry & { isFinalized: boolean };

/** The fields of an L1 account block the receipt check reads. `AccountBlock` from znn-typescript-sdk satisfies it. */
export interface SendBlock {
    blockType: number;
    address: Address;
    toAddress: Address;
    tokenStandard: TokenStandard;
    amount: bigint | number | string;
    data: Uint8Array;
}

/**
 * Reads an account block by hash from the node the Settlement source
 * reads. `nodeSendSource` is the default to build.
 */
export type SendSource = (hash: Hash) => Promise<SendBlock | null>;

/** What the client checked on a result. A check that did not run is `false`, never assumed. */
export interface VerificationReport {
    /** Proofs verified against `postStateRoot`. */
    proofs: number;
    /** `postStateRoot` equals the root Settlement records for the batch. */
    rootChecked: boolean;
    /** Each returned path equals the path the runtime derives, and the result matches the proven values. */
    pathsChecked: boolean;
}

export type Verified<T> = T & { check: VerificationReport };

/**
 * An answer proven against a root. It is Settlement's only when
 * `check.rootChecked` is true. Otherwise the root is the gateway's, so
 * the whole answer is returned under `unverified`.
 */
export type RootChecked<T> =
    | (T & { check: VerificationReport & { rootChecked: true } })
    | (Unverified<T> & { check: VerificationReport & { rootChecked: false } });

/** A leaf whose proof verified. A null value is an absent key. */
export interface ProvenLeaf {
    path: Hex;
    value: Uint8Array | null;
}

export const fromHex = (hex: unknown): Uint8Array => hexToBytes(hex, "a hex field", (detail) => new ZenoCodecError(detail));
export const toHex = (bytes: Uint8Array): Hex => Buffer.from(bytes).toString("hex");

/** The gateway's result as a record. Anything else is a failed structure check. */
export function requireRecord<T>(method: string, value: unknown, what = "result"): T {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new GatewayVerificationError(method, "result structure", `${what} is not an object`);
    }
    return value as T;
}

/** The proofs of a result as a list of records. Anything else is a failed structure check. */
export function requireProofs(method: string, proofs: unknown): PathProof[] {
    if (!Array.isArray(proofs)) {
        throw new GatewayVerificationError(method, "result structure", "proofs is not a list");
    }
    proofs.forEach((p, i) => requireRecord(method, p, `proof ${show(i)}`));
    return proofs as PathProof[];
}

/** Verifies every proof against `root` and returns the proven leaves in order. */
export function verifyProofs(method: string, root: Hex, list: PathProof[]): ProvenLeaf[] {
    const proofs = requireProofs(method, list);
    const rootHash = parseHash(method, "state root", root);
    return proofs.map((p, i) => {
        const where = `proof ${show(i)} (${show(p.path)})`;
        try {
            if (typeof p.present !== "boolean") {
                throw new GatewayVerificationError(method, "proof structure", `${where}: present is not a boolean`);
            }
            if (p.present ? typeof p.value !== "string" : p.value !== null) {
                throw new GatewayVerificationError(method, "proof structure", `${where}: value does not match present`);
            }
            const path = parseHash(method, where, p.path);
            const proof = fromHex(p.proof);
            if (p.present) {
                const value = fromHex(p.value);
                if (!state.verifyProofByPath(rootHash, path, value, proof)) {
                    throw new GatewayVerificationError(method, "inclusion proof", `${where} does not verify`);
                }
                return { path: p.path, value };
            }
            if (!state.verifyAbsenceByPath(rootHash, path, proof)) {
                throw new GatewayVerificationError(method, "absence proof", `${where} does not verify`);
            }
            return { path: p.path, value: null };
        } catch (error) {
            if (error instanceof GatewayVerificationError) throw error;
            throw new GatewayVerificationError(method, "proof structure", `${where}: ${bounded((error as Error).message)}`);
        }
    });
}

export function parseHash(method: string, what: string, hex: string): Hash {
    try {
        return Hash.parse(hex);
    } catch {
        throw new GatewayVerificationError(method, "hash format", `${what} is not 32 bytes of hex`);
    }
}

/**
 * Remembers the Settlement entry of each batch. go-zenon sets a
 * batch's `finalizeAtHeight` once, when it accepts the batch, and the
 * cache relies on that: an entry is kept once it is finalized at a
 * read height, and any other is read again.
 */
export class BatchRootCache {
    private readonly entries = new Map<string, SettlementBatchEntry>();

    constructor(readonly source: SettlementSource) {}

    /**
     * Settlement's entry at height, with finality derived at that
     * height as go-zenon does. An entry finalized at a read height is
     * kept, as `finalizeAtHeight` never changes, and returned for
     * every later read; any other is read again.
     */
    async find(domainId: number, batchId: bigint, height: number): Promise<FoundEntry | null> {
        const key = `${domainId}:${batchId}`;
        const cached = this.entries.get(key);
        if (cached !== undefined && BigInt(height) >= cached.finalizeAtHeight) {
            return { ...cached, isFinalized: true };
        }
        const entry = await this.source.batch(domainId, batchId, height);
        if (entry === null) return null;
        if (typeof entry.finalizeAtHeight !== "bigint") {
            throw new TypeError("Settlement's batch entry has no finalizeAtHeight");
        }
        this.entries.set(key, entry);
        return { ...entry, isFinalized: BigInt(height) >= entry.finalizeAtHeight };
    }
}

const same = (a: Hash, hex: unknown) => typeof hex === "string" && toHex(a.getBytes()) === hex.toLowerCase();

/** What one answer must be, fixed before the request. */
export interface Expected {
    domainId: number;
    /** The caller's tag: a name or a batch id; undefined is latest. */
    tag: TagName | bigint | undefined;
    /** The tag sent to the gateway: a name, or a batch id as a decimal string. */
    wire: string | undefined;
    /**
     * The height of every Settlement read for this answer; null without
     * a Settlement source.
     */
    height: number | null;
    /**
     * Settlement's nextBatchId at height; null without a Settlement
     * source.
     */
    nextBatchId: bigint | null;
}

/**
 * Fixes what the answer must be before the request. With a Settlement
 * source, `latest` and a left-out tag become Settlement's newest batch.
 * A domain without a batch throws `NotFoundError` and one Settlement
 * does not know `UnknownDomainError`, with the gateway's codes for the
 * two: nothing was asked of the gateway, so no check of it failed.
 */
export async function expectBatch(
    method: string,
    roots: BatchRootCache | null,
    domainId: number,
    tag: Tag | undefined
): Promise<Expected> {
    const wire = tag === undefined ? undefined : encodeTag(tag);
    const normal = wire === undefined || !DECIMAL.test(wire) ? (wire as TagName | undefined) : BigInt(wire);
    if (roots === null) return { domainId, tag: normal, wire, height: null, nextBatchId: null };
    const height = await roots.source.height();
    const nextBatchId = await roots.source.nextBatchId(domainId, height);
    if (normal === undefined || normal === "latest") {
        if (nextBatchId === 0n) {
            // A domain nobody registered has no batch either.
            if ((await roots.source.runtimeKind(domainId, height)) === null) {
                throw new UnknownDomainError(`Settlement holds no record for domain ${show(domainId)}`, -32001, method);
            }
            throw new NotFoundError(`Settlement holds no batch for domain ${show(domainId)} yet`, -32004, method);
        }
        return { domainId, tag: normal, wire: (nextBatchId - 1n).toString(), height, nextBatchId };
    }
    return { domainId, tag: normal, wire, height, nextBatchId };
}

const isDomain = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is bigint => typeof value === "bigint" && value >= 0n && value <= U64_MAX;

/**
 * Settlement's entry for the answer's batch, after the answer's domain
 * and batch are bound to the request. Null when there is no Settlement
 * source, or when the batch is one Settlement has not accepted and the
 * tag allows it. A lag is reported only after `compare` has checked
 * the answer against an entry Settlement holds, so a forged answer
 * fails as a verification failure, never as a retryable lag.
 */
export async function settlementEntryFor(
    method: string,
    roots: BatchRootCache | null,
    expected: Expected,
    answer: { domainId: unknown; batchId: unknown },
    compare: (entry: SettlementBatchEntry) => void = () => undefined
): Promise<FoundEntry | null> {
    const { domainId, batchId } = answer;
    if (!isDomain(domainId)) throw new GatewayVerificationError(method, "result structure", `domainId ${show(domainId)} is not a non-negative safe integer`);
    if (!isId(batchId)) throw new GatewayVerificationError(method, "result structure", `batchId ${show(batchId)} is not a u64`);
    if (domainId !== expected.domainId) {
        throw new GatewayVerificationError(method, "domain binding", `the answer is for domain ${show(domainId)}, not ${show(expected.domainId)}`);
    }
    if (typeof expected.tag === "bigint" && batchId !== expected.tag) {
        throw new GatewayVerificationError(method, "batch binding", `the answer is for batch ${show(batchId)}, not ${show(expected.tag)}`);
    }
    if (roots === null || expected.height === null || expected.nextBatchId === null) return null;
    const { height, nextBatchId } = expected;
    const tag = expected.tag;
    if (tag === undefined || tag === "latest") {
        if (batchId !== nextBatchId - 1n) {
            throw new GatewayVerificationError(method, "batch binding", `the answer is for batch ${show(batchId)}, not Settlement's newest batch ${show(nextBatchId - 1n)}`);
        }
    }
    const entry = await roots.find(domainId, batchId, height);
    if (entry === null) {
        if (batchId >= nextBatchId) {
            if (tag === "finalized") {
                throw new StaleAnswerError(method, `Settlement holds no batch ${show(batchId)} yet at height ${show(height)}`);
            }
            return null;
        }
        throw new GatewayVerificationError(method, "batch root", `Settlement has no batch ${show(batchId)} for domain ${show(domainId)}`);
    }
    const lag = (detail: string): never => {
        compare(entry);
        throw new StaleAnswerError(method, detail);
    };
    if (tag === "pending" && batchId < nextBatchId - 1n) {
        lag(`batch ${show(batchId)} is older than Settlement's newest batch ${show(nextBatchId - 1n)} at height ${show(height)}`);
    }
    if (tag === "finalized") {
        if (!entry.isFinalized) lag(`Settlement has not finalized batch ${show(batchId)} at height ${show(height)}`);
        if (batchId + 1n < nextBatchId && (await roots.find(domainId, batchId + 1n, height))?.isFinalized) {
            lag(`Settlement also reports batch ${show(batchId + 1n)} as finalized at height ${show(height)}, so batch ${show(batchId)} is not the newest finalized batch`);
        }
    }
    return entry;
}

/**
 * The proofs of an answer, as a list of records that names exactly the
 * expected paths in order.
 */
export function requireProofsFor(method: string, proofs: unknown, paths: readonly Hex[]): PathProof[] {
    if (!Array.isArray(proofs)) {
        throw new GatewayVerificationError(method, "result structure", "proofs is not a list");
    }
    if (proofs.length !== paths.length) {
        throw new GatewayVerificationError(method, "paths", `the answer holds ${show(proofs.length)} proofs, the request needs ${show(paths.length)}`);
    }
    proofs.forEach((p, i) => {
        requireRecord(method, p, `proof ${show(i)}`);
        if (p.path !== paths[i]) {
            throw new GatewayVerificationError(method, "paths", "the proofs are not for the requested paths, in order");
        }
        const proofBound = 2 * MaxStateProofBytes;
        if (typeof p.proof !== "string" || p.proof.length > proofBound) {
            throw new GatewayVerificationError(method, "proof structure", `proof ${show(i)} is not a string of at most ${proofBound} characters`);
        }
        const valueBound = 2 * MaxRuntimeValueCeiling;
        if (p.value !== null && p.value !== undefined && (typeof p.value !== "string" || p.value.length > valueBound)) {
            throw new GatewayVerificationError(method, "proof structure", `proof ${show(i)}'s value is not null or a string of at most ${valueBound} characters`);
        }
    });
    return proofs as PathProof[];
}

/** Checks a state root against the Settlement batch entry. */
export function checkRoot(method: string, entry: SettlementBatchEntry, answer: { batchId: bigint; postStateRoot: unknown }): void {
    if (!same(entry.postStateRoot, answer.postStateRoot)) {
        throw new GatewayVerificationError(method, "batch root", `postStateRoot differs from Settlement's for batch ${show(answer.batchId)}`);
    }
}

/** Checks every commitment root a getBatch result carries against Settlement's entry. */
export function checkBatch(method: string, entry: SettlementBatchEntry, batch: Batch): void {
    const fields = ["preStateRoot", "postStateRoot", "receiptRoot", "outboxRoot", "daHash"] as const;
    for (const field of fields) {
        if (!same(entry[field], batch[field])) {
            throw new GatewayVerificationError(method, "batch commitment", `${field} differs from Settlement's for batch ${show(batch.batchId)}`);
        }
    }
}

/** Where a structure failure is reported: the gateway method and the check name. */
export interface FailureAt {
    method: string;
    check: string;
}

const RECEIPT_AT: FailureAt = { method: "zeno_getReceipt", check: "receipt structure" };
const PROOF_AT: FailureAt = { method: "zeno_getReceiptProof", check: "result structure" };

const failure = (check: string, detail: string) => new GatewayVerificationError(RECEIPT_AT.method, check, detail);
const proofFailure = (check: string, detail: string) => new GatewayVerificationError(PROOF_AT.method, check, detail);
const failAt = (at: FailureAt, detail: string) => new GatewayVerificationError(at.method, at.check, detail);

/** Lower-case hex of whole bytes, `length` bytes when given, as bytes. */
function hexField(at: FailureAt, what: string, value: unknown, length?: number): Uint8Array {
    if (typeof value !== "string" || !/^(?:[0-9a-f]{2})*$/.test(value)) {
        throw failAt(at, `${what} is not lower-case hex`);
    }
    if (length !== undefined && value.length !== 2 * length) {
        throw failAt(at, `${what} is not ${show(length)} bytes of lower-case hex`);
    }
    return fromHex(value);
}

/** A decoded u64 field: a bigint from 0 to 2^64 - 1. Fails `at` for anything else. */
function u64Of(at: FailureAt, what: string, value: unknown): bigint {
    if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw failAt(at, `${what} is not a u64`);
    return value;
}

/** A non-negative safe integer. */
function intField(at: FailureAt, what: string, value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw failAt(at, `${what} is not a non-negative integer`);
    }
    return value;
}

/** Runs a parse of gateway data, rethrowing any error but a GatewayVerificationError as the structure check of `at`. */
function structure<T>(at: FailureAt, what: string, parse: () => T): T {
    try {
        return parse();
    } catch (error) {
        if (error instanceof GatewayVerificationError) throw error;
        throw failAt(at, `${what}: ${bounded((error as Error).message)}`);
    }
}

/** Fails as the structure check of `at` unless `value` is an object whose keys are exactly `keys`. */
function exactKeys(at: FailureAt, what: string, value: unknown, keys: readonly string[]): void {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw failAt(at, `${what} is not an object`);
    }
    const extra = Object.keys(value).find((key) => !keys.includes(key));
    if (extra !== undefined) throw failAt(at, `${what} has unexpected key ${show(extra)}`);
    const missing = keys.find((key) => !(key in value));
    if (missing !== undefined) throw failAt(at, `${what} lacks ${missing}`);
}

const EVENT_KEYS = ["contractId", "inputIndex", "eventIndex", "topics", "data"] as const;
const OUTBOX_KEYS = [
    "outboxId", "sourceContract", "inputIndex", "outboxIndex", "kind", "targetContract", "recipient", "assetId", "amount", "payload",
] as const;
const OUTBOX_KIND_NAMES = ["L2_DELIVERY", "L1_WITHDRAWAL", "L1_BURN"] as const;
const RESULT_KEYS = [
    "domainId", "batchId", "verified", "tag", "globalInputIndex", "sendHash", "sender", "receipt", "returnData", "events", "outbox", "input",
] as const;

/** The first key, over both objects' keys, whose values are not `===`. */
function firstDifference(got: object, want: Record<string, unknown>): string | undefined {
    const have = got as Record<string, unknown>;
    return [...Object.keys(got), ...Object.keys(want)].find((key) => have[key] !== want[key]);
}

/** The SPEC §27.3 event encoding of one gateway event. */
function encodeEvent(e: EventJson, i: number): Uint8Array {
    const what = `event ${i}`;
    exactKeys(RECEIPT_AT, what, e, EVENT_KEYS);
    if (!Array.isArray(e.topics)) throw failure(RECEIPT_AT.check, `${what} topics is not a list`);
    return new ZenoWriter()
        .bytes32(hexField(RECEIPT_AT, `${what} contractId`, e.contractId, 32))
        .u64(u64Of(RECEIPT_AT, `${what} inputIndex`, e.inputIndex))
        .u32(intField(RECEIPT_AT, `${what} eventIndex`, e.eventIndex))
        .list(e.topics, (w, t) => w.bytes32(hexField(RECEIPT_AT, `${what} topic`, t, 32)))
        .bytes(hexField(RECEIPT_AT, `${what} data`, e.data))
        .finish();
}

/** The SPEC §27.4 OutboxMessage encoding of one gateway outbox item. */
function encodeOutboxItem(o: OutboxJson, i: number): Uint8Array {
    const what = `outbox item ${i}`;
    exactKeys(RECEIPT_AT, what, o, OUTBOX_KEYS);
    const w = new ZenoWriter()
        .bytes32(hexField(RECEIPT_AT, `${what} sourceContract`, o.sourceContract, 32))
        .u64(u64Of(RECEIPT_AT, `${what} inputIndex`, o.inputIndex))
        .u32(intField(RECEIPT_AT, `${what} outboxIndex`, o.outboxIndex));
    const absent = (...fields: (keyof OutboxJson)[]) => {
        for (const field of fields) {
            if (o[field] !== null) throw failure("outbox root", `${what} carries ${field}`);
        }
    };
    const present = (...fields: (keyof OutboxJson)[]) => {
        for (const field of fields) {
            if (o[field] === null) throw failure("outbox root", `${what} lacks ${field}`);
        }
    };
    const amountOf = (): bigint => {
        const amount = o.amount;
        if (typeof amount !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(amount)) throw failure(RECEIPT_AT.check, `${what} amount is not a decimal integer`);
        return BigInt(amount);
    };
    if (o.kind === "L2_DELIVERY") {
        absent("recipient", "assetId", "amount");
        present("targetContract");
        w.u8(OutboxKind.L2_DELIVERY).bytes32(hexField(RECEIPT_AT, `${what} targetContract`, o.targetContract, 32));
    } else if (o.kind === "L1_WITHDRAWAL") {
        absent("targetContract");
        present("recipient", "assetId", "amount");
        const recipient = o.recipient as string;
        let address: Address | undefined;
        try {
            address = Address.parse(recipient);
        } catch {
            // not a z address: the check below refuses it
        }
        if (address === undefined || address.toString() !== recipient) {
            throw failure(RECEIPT_AT.check, `${what} recipient is not a canonical address`);
        }
        const amount = amountOf();
        w.u8(OutboxKind.L1_WITHDRAWAL)
            .address(address.getBytes())
            .bytes32(hexField(RECEIPT_AT, `${what} assetId`, o.assetId, 32))
            .u256(amount);
    } else if (o.kind === "L1_BURN") {
        absent("targetContract", "recipient");
        present("assetId", "amount");
        w.u8(OutboxKind.L1_BURN)
            .bytes32(hexField(RECEIPT_AT, `${what} assetId`, o.assetId, 32))
            .u256(amountOf());
    } else {
        throw failure("outbox root", `${what} has unknown kind ${show(o.kind)}`);
    }
    return w.bytes(hexField(RECEIPT_AT, `${what} payload`, o.payload)).finish();
}

/** The reader's JSON form of a canonical input. */
function inputJson(data: Uint8Array): Record<string, unknown> {
    const r = new ZenoReader(data);
    const kind = r.u8();
    const hash = () => toHex(r.bytes32());
    const head = { inputKind: kind, sourceAccountBlockHash: hash() };
    let json: Record<string, unknown>;
    switch (kind) {
        case InputKind.CALL_L2:
            json = {
                kind: "CallL2", ...head, targetContract: hash(), plasmaLimit: r.u64(),
                depositAsset: hash(), depositAmount: r.u256().toString(), payload: toHex(r.bytes()),
            };
            break;
        case InputKind.DEPOSIT:
            json = {
                kind: "Deposit", ...head, targetContract: hash(), plasmaLimit: r.u64(),
                depositAsset: hash(), depositAmount: r.u256().toString(),
            };
            break;
        case InputKind.BUY_STORAGE:
            json = { kind: "BuyStorage", ...head, contractId: hash(), bytes: r.u64() };
            break;
        case InputKind.CHUNKED_INPUT_FINALIZE:
            json = {
                kind: "ChunkedInputFinalize", ...head, targetContract: hash(), plasmaLimit: r.u64(),
                payloadHash: hash(), totalSize: r.u64(),
            };
            // The gateway's description omits chunks_hash; inputHash
            // binds it.
            r.bytes32();
            break;
        default:
            throw failure("input", `input kind ${show(kind)} has no description`);
    }
    r.end();
    return json;
}

/**
 * The domain send `S` calls and the canonical input zeno-executor builds
 * from it. A ChunkedInputFinalize send yields no input, because its
 * canonical input needs Settlement's consumed record. Throws check
 * `send block`, under `method`, for a block that is not an input send to
 * Settlement.
 */
function inputOfSend(
    method: string,
    S: Hex,
    block: SendBlock
): { domainId: number; input: CanonicalInput | null; payloadHash: Hash | null } {
    const blockFailure = (detail: string) => new GatewayVerificationError(method, "send block", detail);
    if (block.blockType !== BlockTypeEnum.UserSend || block.toAddress.toString() !== SETTLEMENT_ADDRESS.toString()) {
        throw blockFailure(`${show(S)} is not a send to Settlement`);
    }
    try {
        const { name, args } = SettlementContract.decodeCallData("0x" + toHex(block.data));
        const a = args as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
        const hash = (x: string) => Hash.parse(x.slice(2));
        const deposit = () => {
            const amount = BigInt(block.amount);
            return amount === 0n
                ? { depositAsset: new Hash(Buffer.alloc(32)), depositAmount: 0n }
                : { depositAsset: settlement.assetIdFromZts(block.tokenStandard), depositAmount: amount };
        };
        let input: CanonicalInput;
        switch (name) {
            case "CallL2":
                input = {
                    kind: InputKind.CALL_L2, targetContract: hash(a.targetContract), plasmaLimit: a.plasmaLimit,
                    payload: fromHex(a.payload.slice(2)), ...deposit(),
                };
                break;
            case "Deposit":
                input = { kind: InputKind.DEPOSIT, targetContract: hash(a.targetContract), plasmaLimit: a.plasmaLimit, ...deposit() };
                break;
            case "BuyStorage":
                input = { kind: InputKind.BUY_STORAGE, contractId: hash(a.contractId), bytes: a.bytes };
                break;
            case "ChunkedInputFinalize":
                return { domainId: a.domainId, input: null, payloadHash: hash(a.payloadHash) };
            default:
                throw blockFailure(`send ${show(S)} calls Settlement's ${show(name)}, not an input method`);
        }
        return { domainId: a.domainId, input, payloadHash: null };
    } catch (error) {
        if (error instanceof GatewayVerificationError) throw error;
        throw blockFailure(`send ${show(S)}'s call data does not decode: ${bounded((error as Error).message)}`);
    }
}

/**
 * Whether data is a 145-byte kind-8 canonical input of send S carrying
 * payloadHash.
 */
function boundChunkedInput(data: Uint8Array, S: Hex, payloadHash: Hash): boolean {
    return (
        data.length === 145 &&
        data[0] === InputKind.CHUNKED_INPUT_FINALIZE &&
        toHex(data.subarray(1, 33)) === S &&
        toHex(data.subarray(73, 105)) === toHex(payloadHash.getBytes())
    );
}

/**
 * The canonical input of the ChunkedInputFinalize send S, read from
 * zeno_getReceiptProof and bound to S and its payload hash. The caller's
 * input-hash check binds the rest through the committed leaf.
 */
async function chunkedInputData(reads: Pick<GatewayClient, "getReceiptProof">, S: Hex, payloadHash: Hash): Promise<Uint8Array> {
    const proof = requireRecord<ReceiptProofResult>(PROOF_AT.method, (await reads.getReceiptProof(S)).unverified);
    const data = hexField(PROOF_AT, "inputData", proof.inputData);
    if (!boundChunkedInput(data, S, payloadHash)) {
        throw failure("input hash", "the gateway's input data is not the ChunkedInputFinalize of this send and payload");
    }
    return data;
}

/** The check behind GatewayClient.verifyReceipt. */
export async function checkReceipt(
    reads: Pick<GatewayClient, "getReceiptSidecar" | "getReceiptProof">,
    roots: BatchRootCache | null,
    sends: SendSource | null,
    sendHash: Hex,
    r: ReceiptResult
): Promise<boolean> {
    if (typeof sendHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(sendHash)) {
        throw new RangeError("sendHash is not 32 bytes of hex");
    }
    const S = sendHash.toLowerCase();
    if (typeof r !== "object" || r === null) throw failure(RECEIPT_AT.check, "the receipt result is not an object");
    const tag: string = r.tag;
    if (tag !== "pending" && tag !== "latest" && tag !== "finalized") {
        throw failure(RECEIPT_AT.check, `tag ${show(tag)} is not pending, latest or finalized`);
    }
    if (r.sendHash !== S) throw failure("send binding", `the receipt is for send ${show(r.sendHash)}, not ${show(S)}`);
    if (sends === null) throw new Error("verifyReceipt needs a send source");
    const D = intField(RECEIPT_AT, "domainId", r.domainId);
    const block = await sends(Hash.parse(S));
    if (block === null) throw new Error(`the node has no account block ${show(S)} yet`);
    const { domainId, input, payloadHash } = inputOfSend(RECEIPT_AT.method, S, block);
    if (domainId !== D) throw failure("domain binding", `send ${show(S)} calls domain ${show(domainId)}, not the receipt's ${show(D)}`);
    if (!("sender" in r)) throw failure(RECEIPT_AT.check, "the receipt result lacks sender");
    if (typeof r.sender !== "string") throw failure(RECEIPT_AT.check, "sender is not a string");
    if (block.address.toString() !== r.sender) {
        throw failure("sender binding", `send ${show(S)} comes from ${show(block.address.toString())}, not the receipt's sender ${show(r.sender)}`);
    }
    if (roots === null) throw new Error("verifyReceipt needs a settlement source");
    exactKeys(RECEIPT_AT, "the receipt result", r, RESULT_KEYS);
    if (!Array.isArray(r.events)) throw failure(RECEIPT_AT.check, "events is not a list");
    if (!Array.isArray(r.outbox)) throw failure(RECEIPT_AT.check, "outbox is not a list");

    const N = u64Of(RECEIPT_AT, "batchId", r.batchId);
    const I = u64Of(RECEIPT_AT, "globalInputIndex", r.globalInputIndex);
    const entry = await roots.find(D, N, await roots.source.height());
    if (entry === null) return false;
    if (tag === "finalized" && !entry.isFinalized) return false;

    const daHash = toHex(entry.daHash.getBytes());
    const sidecarResult = (await reads.getReceiptSidecar(daHash)).unverified;
    const sidecarBound = 2 * (4 + MaxBatchInputs * (4 + ReceiptSize));
    const { leaves, decoded } = structure(RECEIPT_AT, "sidecar", () => {
        const sidecar = sidecarResult.sidecar;
        if (typeof sidecar === "string" && sidecar.length > sidecarBound) {
            throw failure(RECEIPT_AT.check, `the sidecar is longer than ${show(sidecarBound)} characters`);
        }
        const reader = new ZenoReader(hexField(RECEIPT_AT, "sidecar", sidecar));
        const list = reader.list((x) => x.bytes(ReceiptSize), MaxBatchInputs);
        reader.end();
        return { leaves: list, decoded: list.map(decodeReceipt) };
    });
    if (toHex(merkleRoot(leaves).getBytes()) !== toHex(entry.receiptRoot.getBytes())) {
        throw failure("receipt root", `the sidecar does not hash to the receiptRoot Settlement recorded for batch ${show(N)}`);
    }

    const own = decoded.filter((l) => l.inputIndex === I);
    if (own.length !== 1) throw failure("receipt leaf", `batch ${show(N)}'s sidecar holds ${show(own.length)} receipts for input ${show(I)}`);
    const leaf = own[0];
    if (leaf.batchId !== N) throw failure("receipt leaf", `the leaf names batch ${show(leaf.batchId)}, not ${show(N)}`);

    const statusName = Object.entries(ReceiptStatus).find(([, value]) => value === leaf.status)?.[0];
    if (statusName === undefined) throw failure("receipt leaf", `the leaf's status ${show(leaf.status)} has no name`);
    const h = (x: Hash) => toHex(x.getBytes());
    const wantReceipt: Record<string, unknown> = {
        inputIndex: leaf.inputIndex,
        inputHash: h(leaf.inputHash),
        batchId: leaf.batchId,
        contractId: h(leaf.contractId),
        codeHash: h(leaf.codeHash),
        status: statusName,
        gasUsed: leaf.gasUsed,
        abortCode: leaf.abortCode,
        stateDiffHash: h(leaf.stateDiffHash),
        returnHash: h(leaf.returnHash),
        eventRoot: h(leaf.eventRoot),
        eventCount: leaf.eventCount,
        outboxRoot: h(leaf.outboxRoot),
        outboxCount: leaf.outboxCount,
    };
    const receiptKey = structure(RECEIPT_AT, "receipt", () => firstDifference(r.receipt, wantReceipt));
    if (receiptKey !== undefined) throw failure("receipt leaf", `${show(receiptKey)} differs from the leaf Settlement committed`);
    if (r.events.length !== leaf.eventCount) {
        throw failure("event root", `the result holds ${show(r.events.length)} events, the leaf counts ${show(leaf.eventCount)}`);
    }
    if (r.outbox.length !== leaf.outboxCount) {
        throw failure("outbox root", `the result holds ${show(r.outbox.length)} outbox items, the leaf counts ${show(leaf.outboxCount)}`);
    }

    const encoding = input !== null ? encodeInput(Hash.parse(S), input) : await chunkedInputData(reads, S, payloadHash as Hash);
    if (toHex(sha3(encoding)) !== h(leaf.inputHash)) {
        throw failure("input hash", `the input of send ${show(S)} does not hash to the leaf's inputHash`);
    }

    if (r.input !== null) {
        const input = r.input;
        structure(RECEIPT_AT, "input", () => {
            const inputKey = firstDifference(input, inputJson(encoding));
            if (inputKey !== undefined) throw failure("input", `${show(inputKey)} differs from input ${show(I)}'s data`);
        });
    }

    const data = hexField(RECEIPT_AT, "returnData", r.returnData);
    const wantReturn = data.length === 0 ? new Uint8Array(32) : sha3(data);
    if (toHex(wantReturn) !== h(leaf.returnHash)) {
        throw failure("return hash", "the return data does not hash to the leaf's returnHash");
    }

    if (structure(RECEIPT_AT, "events", () => toHex(merkleRoot(r.events.map(encodeEvent)).getBytes())) !== h(leaf.eventRoot)) {
        throw failure("event root", "the events do not hash to the leaf's eventRoot");
    }
    if (structure(RECEIPT_AT, "outbox", () => toHex(merkleRoot(r.outbox.map(encodeOutboxItem)).getBytes())) !== h(leaf.outboxRoot)) {
        throw failure("outbox root", "the outbox items do not hash to the leaf's outboxRoot");
    }
    r.outbox.forEach((o, i) => {
        const want = settlement.outboxId(D, N, o.inputIndex, o.outboxIndex).toString();
        if (o.outboxId !== want) throw failure("outbox id", `outbox item ${show(i)} has id ${show(o.outboxId)}, want ${show(want)}`);
    });
    return true;
}

/** A receipt, its input and its events, proven against the receiptRoot Settlement accepted. */
export interface ProvenReceipt {
    receipt: Receipt;
    inputData: Uint8Array;
    events: ZenoEvent[];
    /** Whether Settlement reports the batch as finalized. A `latest` result on an unfinalized batch can still be retracted. */
    finalized: boolean;
}

const PROOF_KEYS = [
    "domainId", "batchId", "verified", "tag", "globalInputIndex", "receiptRoot", "inputData", "receipt", "inclusionProof", "events",
] as const;
const EVENT_PROOF_KEYS = ["event", "inclusionProof"] as const;

/** The root a MerkleProof folds `element` to, or a failed `check` when the proof does not parse. */
function foldProof(check: string, what: string, element: Uint8Array, proof: Uint8Array): string {
    try {
        return toHex(settlement.outboxProofRoot(element, proof).getBytes());
    } catch (error) {
        throw proofFailure(check, `${what} does not fold: ${bounded((error as Error).message)}`);
    }
}

/** The check behind GatewayClient.verifyReceiptProof. */
export async function checkReceiptProof(
    roots: BatchRootCache | null,
    sends: SendSource | null,
    sendHash: Hex,
    r: ReceiptProofResult
): Promise<ProvenReceipt | null> {
    if (typeof sendHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(sendHash)) {
        throw new RangeError("sendHash is not 32 bytes of hex");
    }
    const S = sendHash.toLowerCase();
    exactKeys(PROOF_AT, "the result", r, PROOF_KEYS);
    const tag: string = r.tag;
    if (tag !== "pending" && tag !== "latest" && tag !== "finalized") {
        throw failAt(PROOF_AT, `tag ${show(tag)} is not pending, latest or finalized`);
    }
    if (typeof r.verified !== "boolean") throw failAt(PROOF_AT, "verified is not a boolean");
    const domainId = intField(PROOF_AT, "domainId", r.domainId);
    const batchId = u64Of(PROOF_AT, "batchId", r.batchId);
    const inputIndex = u64Of(PROOF_AT, "globalInputIndex", r.globalInputIndex);
    hexField(PROOF_AT, "receiptRoot", r.receiptRoot, 32);
    const inputData = hexField(PROOF_AT, "inputData", r.inputData);
    const receiptBytes = hexField(PROOF_AT, "receipt", r.receipt);
    const receiptProof = hexField(PROOF_AT, "inclusionProof", r.inclusionProof);
    if (!Array.isArray(r.events)) throw failAt(PROOF_AT, "events is not a list");
    const events: unknown[] = r.events;
    if (sends === null) throw new Error("verifyReceiptProof needs a send source");
    if (roots === null) throw new Error("verifyReceiptProof needs a settlement source");

    const block = await sends(Hash.parse(S));
    if (block === null) throw new Error(`the node has no account block ${show(S)} yet`);
    const sent = inputOfSend(PROOF_AT.method, S, block);
    if (sent.domainId !== domainId) {
        throw proofFailure("domain binding", `send ${show(S)} calls domain ${show(sent.domainId)}, not the result's ${show(domainId)}`);
    }

    if (foldProof("receipt proof", "the receipt's inclusionProof", receiptBytes, receiptProof) !== r.receiptRoot) {
        throw proofFailure("receipt proof", "the receipt does not fold to the result's receiptRoot");
    }

    const entry = await roots.find(domainId, batchId, await roots.source.height());
    if (entry === null) return null;
    if (!same(entry.receiptRoot, r.receiptRoot)) {
        throw proofFailure("batch root", `receiptRoot differs from Settlement's for batch ${show(batchId)}`);
    }

    const receipt = structure(PROOF_AT, "receipt", () => decodeReceipt(receiptBytes));
    if (receipt.batchId !== batchId) {
        throw proofFailure("receipt leaf", `the receipt names batch ${show(receipt.batchId)}, not ${show(batchId)}`);
    }
    if (receipt.inputIndex !== inputIndex) {
        throw proofFailure("receipt leaf", `the receipt names input ${show(receipt.inputIndex)}, not ${show(inputIndex)}`);
    }

    if (toHex(sha3(inputData)) !== toHex(receipt.inputHash.getBytes())) {
        throw proofFailure("input hash", "inputData does not hash to the receipt's inputHash");
    }

    if (inputData.length < 33 || toHex(inputData.subarray(1, 33)) !== S) {
        throw proofFailure("send binding", `inputData is not the input of send ${show(S)}`);
    }
    if (sent.input !== null && toHex(inputData) !== toHex(encodeInput(Hash.parse(S), sent.input))) {
        throw proofFailure("send binding", `inputData is not the input send ${show(S)} makes`);
    }
    if (sent.payloadHash !== null && !boundChunkedInput(inputData, S, sent.payloadHash)) {
        throw proofFailure("send binding", `inputData is not the ChunkedInputFinalize input of send ${show(S)} and its payload`);
    }

    if (events.length !== receipt.eventCount) {
        throw proofFailure("event proof", `the result holds ${show(events.length)} events, the receipt counts ${show(receipt.eventCount)}`);
    }
    const eventRoot = toHex(receipt.eventRoot.getBytes());
    const decoded = events.map((raw, j) => {
        exactKeys(PROOF_AT, `event proof ${show(j)}`, raw, EVENT_PROOF_KEYS);
        const e = {
            event: hexField(PROOF_AT, `event ${show(j)}`, (raw as { event: unknown }).event),
            proof: hexField(PROOF_AT, `event ${show(j)} inclusionProof`, (raw as { inclusionProof: unknown }).inclusionProof),
        };
        if (foldProof("event proof", `event ${show(j)}`, e.event, e.proof) !== eventRoot) {
            throw proofFailure("event proof", `event ${show(j)} does not fold to the receipt's eventRoot`);
        }
        const event = structure({ ...PROOF_AT, check: "event proof" }, `event ${show(j)}`, () => decodeEvent(e.event));
        if (event.inputIndex !== receipt.inputIndex || event.eventIndex !== j) {
            throw proofFailure("event proof", `event ${show(j)} is not at input ${show(receipt.inputIndex)}, position ${show(j)}`);
        }
        return event;
    });
    return { receipt, inputData, events: decoded, finalized: entry.isFinalized };
}

export type ReadView = ReadResult;

/**
 * An id of 32 bytes of hex, lower-cased. Throws `RangeError` for
 * anything else.
 */
export function normalizeHash(what: string, value: unknown): Hex {
    if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
        throw new RangeError(`${what} must be 64 hex characters`);
    }
    return value.toLowerCase();
}

const OUTBOX_AT: FailureAt = { method: "zeno_getOutboxProof", check: "result structure" };
const OUTBOX_MESSAGE_AT: FailureAt = { method: OUTBOX_AT.method, check: "outbox message" };

/**
 * Checks a zeno_getOutboxProof answer against the id asked for: the
 * id names the message's domain, batch and indexes, the message folds
 * to the answer's `outboxRoot`, and `decoded` is the message as the
 * client decodes it. Only a root Settlement confirmed proves the
 * message's content: with a Settlement source and a batch it holds,
 * the root must be the batch entry's, and finality and
 * `processedOutbox` come from Settlement at one height. Otherwise
 * everything but the id is returned under `unverified`.
 */
export async function checkOutboxProof(
    roots: BatchRootCache | null,
    outboxId: Hex,
    r: unknown
): Promise<OutboxProofReply> {
    const id = normalizeHash("outboxId", outboxId);
    const answer = requireRecord<Record<string, unknown>>(OUTBOX_AT.method, r);
    const domainId = intField(OUTBOX_AT, "domainId", answer.domainId);
    const batchId = u64Of(OUTBOX_AT, "batchId", answer.batchId);
    const outboxRoot = toHex(hexField(OUTBOX_AT, "outboxRoot", answer.outboxRoot, 32));
    const message = answer.message as string;
    const messageBytes = hexField(OUTBOX_AT, "message", message);
    const inclusionProof = answer.inclusionProof as string;
    const proofBytes = hexField(OUTBOX_AT, "inclusionProof", inclusionProof);

    const msg = structure(OUTBOX_MESSAGE_AT, "message", () => decodeOutboxMessage(messageBytes));
    const named = settlement.outboxId(domainId, batchId, msg.inputIndex, msg.outboxIndex).toString();
    if (named !== id) {
        throw failAt(
            { method: OUTBOX_AT.method, check: "outbox id" },
            `the proof is for outbox message ${show(named)}, not ${show(id)}`
        );
    }
    const folded = structure({ method: OUTBOX_AT.method, check: "outbox proof" }, "proof", () =>
        toHex(settlement.outboxProofRoot(messageBytes, proofBytes).getBytes()));
    if (folded !== outboxRoot) {
        throw failAt({ method: OUTBOX_AT.method, check: "outbox proof" }, "the message does not fold to the answer's outboxRoot");
    }

    const decoded: OutboxJson = {
        outboxId: id,
        sourceContract: toHex(msg.sourceContract.getBytes()),
        inputIndex: msg.inputIndex,
        outboxIndex: msg.outboxIndex,
        kind: OUTBOX_KIND_NAMES[msg.kind],
        targetContract: msg.kind === OutboxKind.L2_DELIVERY ? toHex(msg.targetContract.getBytes()) : null,
        recipient: msg.kind === OutboxKind.L1_WITHDRAWAL ? msg.recipient.toString() : null,
        assetId: msg.kind === OutboxKind.L2_DELIVERY ? null : toHex(msg.assetId.getBytes()),
        amount: msg.kind === OutboxKind.L2_DELIVERY ? null : msg.amount.toString(),
        payload: toHex(msg.payload),
    };
    const got = answer.decoded;
    const wantKeys = Object.keys(decoded) as (keyof OutboxJson)[];
    if (
        typeof got !== "object" || got === null || Array.isArray(got) ||
        Object.keys(got).length !== wantKeys.length ||
        wantKeys.some((key) => (got as Record<string, unknown>)[key] !== decoded[key])
    ) {
        throw failAt(OUTBOX_MESSAGE_AT, "decoded differs from the message");
    }

    let entryRead: { finalized: boolean; processedOutbox: boolean } | null = null;
    if (roots !== null) {
        const height = await roots.source.height();
        const entry = await roots.find(domainId, batchId, height);
        if (entry !== null) {
            if (!same(entry.outboxRoot, outboxRoot)) {
                throw failAt(
                    { method: OUTBOX_AT.method, check: "batch root" },
                    `the outboxRoot differs from the one Settlement recorded for batch ${show(batchId)}`
                );
            }
            entryRead = {
                finalized: entry.isFinalized,
                processedOutbox: await roots.source.processedOutbox(Hash.parse(id), height),
            };
        }
    }
    if (entryRead === null) {
        return {
            outboxId: id,
            unverified: { domainId, batchId, outboxRoot, message, inclusionProof, decoded },
            check: { rootChecked: false },
        };
    }
    return {
        domainId, batchId, outboxId: id, outboxRoot, message, inclusionProof, decoded,
        finalized: entryRead.finalized, processedOutbox: entryRead.processedOutbox,
        check: { rootChecked: true },
    };
}

/**
 * Checks a zeno_getBundle answer: the bundle hashes to the `daHash`
 * asked for. The domain and batch the gateway names stay unproven.
 */
export function checkBundle(daHash: Hex, r: unknown): BundleAnswer {
    const method = "zeno_getBundle";
    const want = normalizeHash("daHash", daHash);
    const at: FailureAt = { method, check: "bundle hash" };
    const answer = requireRecord<Record<string, unknown>>(method, r);
    if (typeof answer.daHash !== "string" || answer.daHash.toLowerCase() !== want) {
        throw failAt(at, "the answer names another daHash");
    }
    const bytes = hexField(at, "bundle", answer.bundle);
    if (toHex(sha3(bytes)) !== want) throw failAt(at, `the bundle does not hash to ${show(want)}`);
    return {
        daHash: want,
        bundle: toHex(bytes),
        unproven: { domainId: answer.domainId as number, batchId: answer.batchId as bigint },
        check: { hashChecked: true },
    };
}

/** The gateway's answer after a record check, as `{ unverified }`. */
export function unverifiedOf<T>(method: string, value: unknown): Unverified<T> {
    return { unverified: requireRecord<T>(method, value) };
}

/**
 * Checks a list answer against the filter that was sent: the page is
 * for the domain asked for, and every item lies in the batch range
 * and matches the filter fields it carries. The page stays unverified.
 * `matches` returns the name of the first filter field an item
 * breaks, or null.
 */
export function checkPage<T>(
    method: string,
    filter: ListFilter,
    page: unknown,
    matches: (item: Record<string, unknown>) => string | null
): Unverified<Page<T>> {
    const record = requireRecord<Record<string, unknown>>(method, page);
    if (!Array.isArray(record.items)) {
        throw new GatewayVerificationError(method, "result structure", "items is not a list");
    }
    if (record.domainId !== filter.domainId) {
        throw new GatewayVerificationError(
            method, "domain binding", `the page is for domain ${show(record.domainId)}, not ${show(filter.domainId)}`
        );
    }
    record.items.forEach((item: unknown, i: number) => {
        const entry = requireRecord<Record<string, unknown>>(method, item, `item ${show(i)}`);
        const outside = (field: string) =>
            new GatewayVerificationError(method, "filter", `item ${show(i)} does not match the filter's ${field}`);
        if (filter.fromBatch !== undefined && !(typeof entry.batchId === "bigint" && entry.batchId >= BigInt(filter.fromBatch))) {
            throw outside("fromBatch");
        }
        if (filter.toBatch !== undefined && typeof filter.toBatch !== "string" && !(typeof entry.batchId === "bigint" && entry.batchId <= BigInt(filter.toBatch))) {
            throw outside("toBatch");
        }
        const broken = matches(entry);
        if (broken !== null) throw outside(broken);
    });
    return { unverified: record as unknown as Page<T> };
}

const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : value);
const recordOf = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** The filter fields of a getInputs item. */
export const inputMatches = (filter: InputFilter) => (item: Record<string, unknown>): string | null => {
    if (filter.sender !== undefined && item.sender !== filter.sender) return "sender";
    if (filter.inputKind !== undefined && item.inputKind !== filter.inputKind) return "inputKind";
    if (filter.contractId !== undefined && lower(recordOf(item.receipt).contractId) !== filter.contractId.toLowerCase()) {
        return "contractId";
    }
    return null;
};

/** The filter fields of a getEvents item. */
export const eventMatches = (filter: EventFilter) => (item: Record<string, unknown>): string | null => {
    if (filter.contractId !== undefined && lower(item.contractId) !== filter.contractId.toLowerCase()) return "contractId";
    const topics = Array.isArray(item.topics) ? item.topics : [];
    for (let j = 0; j < (filter.topics ?? []).length; j++) {
        const want = (filter.topics as (Hex | null)[])[j];
        if (want !== null && lower(topics[j]) !== want.toLowerCase()) return "topics";
    }
    return null;
};

/** The filter fields of a getOutbox item. */
export const outboxMatches = (filter: OutboxFilter) => (item: Record<string, unknown>): string | null =>
    filter.recipient !== undefined && item.recipient !== filter.recipient ? "recipient" : null;
