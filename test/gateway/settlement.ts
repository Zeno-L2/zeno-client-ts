import { Hash } from "znn-typescript-sdk";
import type { SettlementBatchEntry, SettlementSource } from "../../src/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/**
 * A batch entry built from the commitments of a recorded or built
 * batch.
 */
export const entryOf = (batch: Json, finalized = false): SettlementBatchEntry => ({
    preStateRoot: Hash.parse(batch.preStateRoot),
    postStateRoot: Hash.parse(batch.postStateRoot),
    receiptRoot: Hash.parse(batch.receiptRoot),
    outboxRoot: Hash.parse(batch.outboxRoot),
    daHash: Hash.parse(batch.daHash),
    finalizeAtHeight: finalized ? 0n : 2n ** 64n - 1n,
});

/** Finds the entry of one batch, whatever the height. */
export type BatchFn = (domainId: number, batchId: bigint) => Promise<SettlementBatchEntry | null>;

/**
 * A SettlementSource that logs every read with the height it was given.
 */
export interface StandIn extends SettlementSource {
    reads: string[];
}

/**
 * Stands in for Settlement. `height()` returns 1, 2, 3 and so on on
 * successive calls, and every other answer ignores the height:
 * `nextBatchId` is one past the highest entry unless given (a closure
 * with none given throws when it is read), and `runtimeKind` is 0
 * unless given. Each read is logged in `reads` with the height it was
 * given, for example `batch 1 0 @3`.
 */
export function standIn(
    entries: Record<string, SettlementBatchEntry> | BatchFn,
    options: { nextBatchId?: bigint; runtimeKind?: number | null; processed?: Set<string> } = {}
): StandIn {
    const find: BatchFn =
        typeof entries === "function" ? entries : async (_domain, id) => entries[String(id)] ?? null;
    const next =
        options.nextBatchId ??
        (typeof entries === "function" ? null : Object.keys(entries).reduce((m, k) => (BigInt(k) >= m ? BigInt(k) + 1n : m), 0n));
    let calls = 0;
    const reads: string[] = [];
    return {
        reads,
        height: async () => ++calls,
        batch: async (domainId, batchId, height) => {
            reads.push(`batch ${domainId} ${batchId} @${height}`);
            return find(domainId, batchId);
        },
        nextBatchId: async (domainId, height) => {
            reads.push(`nextBatchId ${domainId} @${height}`);
            if (next === null) throw new Error("this stand-in has no nextBatchId");
            return next;
        },
        runtimeKind: async (domainId, height) => {
            reads.push(`runtimeKind ${domainId} @${height}`);
            return options.runtimeKind === undefined ? 0 : options.runtimeKind;
        },
        processedOutbox: async (id, height) => {
            reads.push(`processedOutbox ${id.toString()} @${height}`);
            return options.processed?.has(id.toString()) ?? false;
        },
    };
}

/**
 * The fields of an answer that is returned under `unverified` when its
 * root was not checked against Settlement, and at top level otherwise.
 */
export const body = <T = Json>(answer: object): T => ((answer as { unverified?: T }).unverified ?? answer) as T;
