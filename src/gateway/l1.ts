import { AccountBlock, Hash, settlement, state } from "znn-typescript-sdk";
import type { LedgerApi } from "znn-typescript-sdk";
import type { SendSource, SettlementBatchEntry } from "./verify.js";

/**
 * Settlement as the client reads it: every read for one answer at one
 * momentum height.
 */
export interface SettlementSource {
    /** The newest momentum height the source reads at. */
    height(): Promise<number>;
    /**
     * Settlement's entry for the batch at height, or null when it holds
     * none. The entry's `finalizeAtHeight` is Settlement's; the client
     * derives finality from it at the read height.
     */
    batch(domainId: number, batchId: bigint, height: number): Promise<SettlementBatchEntry | null>;
    /**
     * The domain's nextBatchId at height: 0 before its first accepted
     * batch.
     */
    nextBatchId(domainId: number, height: number): Promise<bigint>;
    /**
     * The runtimeKind of the domain's record at height, or null when
     * the domain has no record.
     */
    runtimeKind(domainId: number, height: number): Promise<number | null>;
    /**
     * Whether Settlement has registered outboxId as relayed, at
     * height.
     */
    processedOutbox(outboxId: Hash, height: number): Promise<boolean>;
}

/**
 * A SettlementSource over a header source and Settlement storage.
 * Errors from either propagate unchanged.
 */
export function settlementSourceOf(
    headers: Pick<state.MomentumHeaderSource, "latest">,
    storage: Pick<settlement.SettlementStorage, "readBatch" | "readVariable" | "isOutboxProcessed">
): SettlementSource {
    return {
        height: async () => (await headers.latest()).header.height,
        batch: (domainId, batchId, height) => storage.readBatch(domainId, batchId, height),
        nextBatchId: async (domainId, height) => {
            const v = await storage.readVariable(
                height, settlement.SettlementKeys.inputSequenceCursor(domainId), "inputSequenceCursor"
            );
            return v === null ? 0n : BigInt(String(v.nextBatchId));
        },
        runtimeKind: async (domainId, height) => {
            const v = await storage.readVariable(height, settlement.SettlementKeys.domainRecord(domainId), "domainRecord");
            return v === null ? null : Number(String(v.runtimeKind));
        },
        processedOutbox: (outboxId, height) => storage.isOutboxProcessed(height, outboxId),
    };
}

/**
 * A `NodeHeaderSource` that keeps the header it bound last. All reads
 * for one answer are at one height, and each would ask the node for
 * that height's header again. A frontier whose hash differs from the
 * kept header's is bound anew, so a replaced momentum is not kept.
 */
function keepingHeader(ledger: LedgerApi): state.MomentumHeaderSource {
    const node = new state.NodeHeaderSource(ledger);
    let last: state.BoundHeader | null = null;
    const bind = async (height: number) => (last = await node.headerAt(height));
    return {
        headerAt: async (height) => (last?.header.height === height ? last : bind(height)),
        latest: async () => {
            const { height, hash } = await ledger.getFrontierMomentum();
            return last?.header.height === height && last.header.hash.toString() === hash.toString() ? last : bind(height);
        },
    };
}

/**
 * Reads Settlement through `ledger`, each value proven against the
 * momentum `headers` binds. With the default header source that is the
 * momentum the node names, its hash recomputed, with no finality. With
 * a `LightClient` the momentum is final from the caller's checkpoint.
 */
export function nodeSettlementSource(
    ledger: LedgerApi,
    headers: state.MomentumHeaderSource = keepingHeader(ledger)
): SettlementSource {
    return settlementSourceOf(headers, new settlement.SettlementStorage(ledger, headers));
}

const MAX_DATA_CHARS = 21_848; // base64 of 16 384 bytes
const MAX_KEY_CHARS = 128;
const MAX_AMOUNT_CHARS = 79;
const MAX_NONCE_CHARS = 16;
const MAX_HASH_CHARS = 64;

const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

function record(value: unknown, name: string): Record<string, unknown> {
    if (!isRecord(value)) throw new TypeError(`${name} is not an object`);
    return value;
}

function text(value: unknown, name: string, max: number): string {
    if (typeof value !== "string") throw new TypeError(`${name} is not a string`);
    if (value.length > max) throw new RangeError(`${name} is longer than ${max} characters`);
    return value;
}

function uint(value: unknown, name: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`${name} is not a non-negative safe integer`);
    }
    return value;
}

function optionalText(value: unknown, name: string, max: number): string | null | undefined {
    return value === undefined || value === null ? value : text(value, name, max);
}

/**
 * Checks a node's raw reply for a send block and builds the object the
 * SDK parser reads from whitelisted fields only. A field the send check
 * does not read never reaches the parser.
 */
function sendReply(raw: unknown): Record<string, unknown> {
    const r = record(raw, "the block");
    const acknowledged = record(r.momentumAcknowledged, "momentumAcknowledged");
    const out: Record<string, unknown> = {
        version: uint(r.version, "version"),
        chainIdentifier: uint(r.chainIdentifier, "chainIdentifier"),
        blockType: uint(r.blockType, "blockType"),
        hash: text(r.hash, "hash", MAX_HASH_CHARS),
        previousHash: text(r.previousHash, "previousHash", MAX_HASH_CHARS),
        height: uint(r.height, "height"),
        momentumAcknowledged: {
            hash: text(acknowledged.hash, "momentumAcknowledged.hash", MAX_HASH_CHARS),
            height: uint(acknowledged.height, "momentumAcknowledged.height"),
        },
        address: text(r.address, "address", MAX_HASH_CHARS),
        toAddress: text(r.toAddress, "toAddress", MAX_HASH_CHARS),
        amount: text(r.amount, "amount", MAX_AMOUNT_CHARS),
        tokenStandard: text(r.tokenStandard, "tokenStandard", MAX_HASH_CHARS),
        fromBlockHash: text(r.fromBlockHash, "fromBlockHash", MAX_HASH_CHARS),
        data: optionalText(r.data, "data", MAX_DATA_CHARS),
        fusedPlasma: uint(r.fusedPlasma, "fusedPlasma"),
        difficulty: uint(r.difficulty, "difficulty"),
        nonce: text(r.nonce, "nonce", MAX_NONCE_CHARS),
        publicKey: optionalText(r.publicKey, "publicKey", MAX_KEY_CHARS),
        signature: optionalText(r.signature, "signature", MAX_KEY_CHARS),
    };
    const descendants = r.descendantBlocks;
    if (descendants !== undefined && descendants !== null) {
        if (!Array.isArray(descendants)) throw new TypeError("descendantBlocks is not a list");
        if (descendants.length > 0) throw new RangeError("a send block holds no descendant blocks");
    }
    out.descendantBlocks = descendants;
    if (r.confirmationDetail !== undefined && r.confirmationDetail !== null) {
        const c = record(r.confirmationDetail, "confirmationDetail");
        out.confirmationDetail = {
            numConfirmations: uint(c.numConfirmations, "confirmationDetail.numConfirmations"),
            momentumHeight: uint(c.momentumHeight, "confirmationDetail.momentumHeight"),
            momentumHash: text(c.momentumHash, "confirmationDetail.momentumHash", MAX_HASH_CHARS),
            momentumTimestamp: uint(c.momentumTimestamp, "confirmationDetail.momentumTimestamp"),
        };
    }
    return out;
}

/**
 * Reads a send block from `ledger` and checks it against the momentum
 * that confirms it: the block's hash must be the one asked for, and the
 * block must be listed in the content of the header `headers` binds at
 * its confirmation height. Returns null for an unknown send and for one
 * no momentum holds yet. Trust follows `headers`, as for
 * `nodeSettlementSource`.
 */
export function nodeSendSource(
    ledger: LedgerApi,
    headers: state.MomentumHeaderSource = new state.NodeHeaderSource(ledger)
): SendSource {
    return async (hash: Hash) => {
        const raw = await ledger.client.sendRequest("ledger.getAccountBlockByHash", [hash.toString()]);
        if (raw === null || raw === undefined) return null;
        const block = AccountBlock.fromJson(sendReply(raw));
        if (!block.confirmationDetail) return null;
        if (block.hash.toString() !== hash.toString()) {
            throw new state.LightClientError("ErrBlockHash", "the node returned another block than the one asked for");
        }
        const height = block.confirmationDetail.momentumHeight;
        if (!Number.isSafeInteger(height) || height < 1) {
            throw new state.MomentumHeaderError("the block's confirmation height is not a momentum height");
        }
        const { header } = await headers.headerAt(height);
        const momentum = await ledger.getMomentumByHash(header.hash);
        if (momentum === null) throw new state.MomentumHeaderError("the node has no momentum for the header");
        state.verifyAccountBlock(header, momentum.content, block);
        return block;
    };
}
