import type { Client, Hash } from "znn-typescript-sdk";
import { hexToBytes } from "../bytes.js";
import { ZenoCodecError } from "../codec.js";
import { show } from "../format.js";
import { encodeTag, encodeU64 } from "./tag.js";
import { RuntimeKind } from "../constants.js";
import { pathDerivationFor } from "../runtime/registry.js";
import type { PathDerivation } from "../runtime/registry.js";
import { ContractsProfile, contractsProfile } from "./contracts.js";
import { GatewayVerificationError, SimulationRetryableError, mapGatewayError } from "./errors.js";
import { DEFAULT_MAX_RESPONSE_SIZE, DEFAULT_TIMEOUT_MS, HttpClient } from "./http.js";
import { GatewaySocket } from "./ws.js";
import { decodeU64s } from "./wire.js";
import { BatchRootCache, checkBatch, checkBundle, checkOutboxProof, checkPage, checkReceipt, checkReceiptProof, checkRoot, eventMatches, expectBatch, fromHex, inputMatches, normalizeHash, outboxMatches, parseHash, requireProofsFor, requireRecord, settlementEntryFor, toHex, unverifiedOf, verifyProofs } from "./verify.js";
import type { SettlementSource } from "./l1.js";
import type { ProvenReceipt, RootChecked, SendSource } from "./verify.js";
import type {
    Batch,
    BatchAnswer,
    BatchResult,
    BundleAnswer,
    ChainInfo,
    EventFilter,
    EventItem,
    Head,
    Hex,
    InputFilter,
    InputItem,
    ListFilter,
    OutboxFilter,
    OutboxItem,
    OutboxProofReply,
    Page,
    ProofAnswer,
    ProofResult,
    ReadAnswer,
    ReadResult,
    ReceiptProofResult,
    ReceiptResult,
    SidecarResult,
    SimulateInput,
    SimulateResult,
    StateResult,
    StateValue,
    SubscriptionKinds,
    Tag,
    Unverified,
} from "./types.js";

/** Delivers the gateway's `zeno_subscription` notifications to a handler. Returns a function that stops the delivery. */
export interface NotificationSource {
    onNotification(handler: (params: { subscription: string; result: unknown }) => void): () => void;
}

export interface GatewayClientOptions {
    /**
     * Reads Settlement at one momentum height per answer. With it,
     * every answer whose batch Settlement holds at the client's height
     * is compared with that batch's entry, whatever its tag or
     * `verified` flag. Without it, proofs are still checked against
     * the root the response names, and `rootChecked` stays false.
     * `nodeSettlementSource(ledger)` builds the default: it proves each
     * entry against the momentum the node names, its hash recomputed,
     * with no finality. Pass a source built with a `LightClient` for
     * finality from your checkpoint.
     */
    settlement?: SettlementSource;
    /**
     * Reads L1 send blocks for `verifyReceipt` and checks each against
     * the momentum that confirms it. `nodeSendSource(ledger)` builds
     * the default, with the trust of `nodeSettlementSource`.
     */
    sends?: SendSource;
    /** Required for `subscribe`. A WebSocket URL given to `connect` supplies it. */
    notifications?: NotificationSource;
    /** Called by `close`. */
    onClose?: () => void;
    /** Receives an error a subscription handler throws while `subscribe` delivers the results queued before it returned. */
    onError?: (error: Error) => void;
}

/** The most results queued across all subscription ids that no handler has claimed yet. Later notifications are dropped. */
const EARLY_NOTIFICATION_LIMIT = 16;

/**
 * Client for the gateway's `zeno_*` JSON-RPC API. One client serves every
 * domain, because the method set is the same for each. Requests over
 * `http(s)` and over a WebSocket use zeno-client-ts transports that bound
 * the size and the duration of each response.
 */
export class GatewayClient {
    private readonly handlers = new Map<string, (result: unknown) => void>();
    private readonly early = new Map<string, unknown[]>();
    private earlyCount = 0;
    private subscribing = 0;
    private stopNotifications: (() => void) | null = null;
    private readonly roots: BatchRootCache | null;
    private readonly infos = new Map<number, Promise<Unverified<ChainInfo>>>();
    private readonly runtimeKinds = new Map<number, Promise<number>>();

    constructor(
        private readonly rpc: Client,
        private readonly options: GatewayClientOptions = {}
    ) {
        this.roots = options.settlement ? new BatchRootCache(options.settlement) : null;
    }

    /**
     * Builds a client for `url`. A `ws://` or `wss://` URL opens a
     * WebSocket, which also carries subscriptions. An `http://` or
     * `https://` URL serves requests only. `maxResponseSize` is the most
     * bytes one response or WebSocket message may hold (default 64 MiB).
     * A WebSocket message over it closes the connection, which is never
     * reopened, and `onError` receives the `ResponseSizeError`. From Node
     * 22.23.0, 24.17.0 and 26.1.0, undici's default `maxPayloadSize`
     * (128 MiB) makes the runtime fail the connection first, so requests
     * and `onError` get `the gateway WebSocket failed` and a larger limit
     * has no effect on a WebSocket there. Earlier Node releases have no
     * such limit, and a browser buffers each whole message.
     * `maxResponseSize` must be a safe integer of at least 1.
     * `timeoutMs` (default 30 s) bounds the WebSocket open and each
     * request, and must be an integer from 1 to 2,147,483,647
     * (`RangeError` otherwise).
     * `onError` also receives a connection close or error the caller did
     * not start, a malformed message and an error a subscription handler
     * throws.
     */
    static async connect(
        url: string,
        options: { timeoutMs?: number; settlement?: SettlementSource; sends?: SendSource; maxResponseSize?: number; onError?: (error: Error) => void } = {}
    ): Promise<GatewayClient> {
        const maxResponseSize = options.maxResponseSize ?? DEFAULT_MAX_RESPONSE_SIZE;
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        if (/^https?:/i.test(url)) {
            return new GatewayClient(new HttpClient(url, maxResponseSize, undefined, timeoutMs), { settlement: options.settlement, sends: options.sends });
        }
        if (/^wss?:/i.test(url)) {
            const socket = await GatewaySocket.open(url, maxResponseSize, timeoutMs, options.onError);
            return new GatewayClient(socket, { settlement: options.settlement, sends: options.sends, notifications: socket, onClose: () => socket.close(), onError: options.onError });
        }
        throw new TypeError("the gateway URL must start with http://, https://, ws:// or wss://");
    }

    /** Stops notifications and closes a WebSocket transport. */
    close(): void {
        this.stopNotifications?.();
        this.stopNotifications = null;
        this.handlers.clear();
        this.clearEarly();
        this.options.onClose?.();
    }

    private async call<T>(method: string, params: unknown[]): Promise<T> {
        let result: unknown;
        try {
            result = await this.rpc.sendRequest(method, params);
        } catch (error) {
            throw mapGatewayError(error, method);
        }
        return decodeU64s(method, result) as T;
    }

    async chainInfo(domainId: number): Promise<Unverified<ChainInfo>> {
        return unverifiedOf("zeno_chainInfo", await this.call("zeno_chainInfo", [domainId]));
    }

    async getHead(domainId: number): Promise<Unverified<Head>> {
        return unverifiedOf("zeno_getHead", await this.call("zeno_getHead", [domainId]));
    }

    /** The `contracts/1` helpers. Throws `UnsupportedProfileError` for a domain without the profile. */
    contracts(domainId: number): Promise<ContractsProfile> {
        return contractsProfile(this, domainId);
    }

    /**
     * The domain's description as the gateway first sent it, read once
     * per domain. The cache keeps `status` and `inconsistentAt` from
     * that first answer: read them from `getHead` or a fresh
     * `chainInfo`. An answer without a `runtimeKind` is not kept: until
     * the gateway has read the domain's record, it names no profiles
     * and no views either.
     */
    info(domainId: number): Promise<Unverified<ChainInfo>> {
        let cached = this.infos.get(domainId);
        if (!cached) {
            cached = this.chainInfo(domainId);
            this.infos.set(domainId, cached);
            const drop = () => this.infos.delete(domainId);
            cached.then(({ unverified }) => unverified.runtimeKind === null && drop(), drop);
        }
        return cached;
    }

    /**
     * Returns the batch the caller asked for. The answer's domain, and
     * its batch for a numeric tag, must be the ones asked for, and
     * `verified` is not read. With a Settlement source, `latest` and a
     * left-out tag are sent as Settlement's newest batch id, a batch
     * Settlement holds is compared with its entry whatever the tag, and
     * `finalized` needs the newest batch finalized at the client's
     * height. A `StaleAnswerError` means the client's height and the
     * gateway's last poll differ in either direction, and a resolved
     * `latest` the gateway has not indexed yet answers `NotFoundError`;
     * both are retryable.
     */
    async getBatch(domainId: number, tag?: Tag): Promise<BatchResult> {
        const method = "zeno_getBatch";
        const expected = await expectBatch(method, this.roots, domainId, tag);
        const batch = requireRecord<Batch>(method, await this.call(method, withTag([domainId], expected.wire)));
        const entry = await settlementEntryFor(method, this.roots, expected, batch, (e) => checkBatch(method, e, batch));
        if (entry === null) return { unverified: batch, check: { rootChecked: false } };
        checkBatch(method, entry, batch);
        const hex = (hash: Hash) => toHex(hash.getBytes());
        const answer: BatchAnswer = {
            domainId: batch.domainId,
            batchId: batch.batchId,
            preStateRoot: hex(entry.preStateRoot),
            postStateRoot: hex(entry.postStateRoot),
            receiptRoot: hex(entry.receiptRoot),
            outboxRoot: hex(entry.outboxRoot),
            daHash: hex(entry.daHash),
            unproven: { firstInputSeq: batch.firstInputSeq, lastInputSeq: batch.lastInputSeq, inputs: batch.inputs },
        };
        return { ...answer, check: { rootChecked: true } };
    }

    async getReceipt(sendHash: Hex): Promise<Unverified<ReceiptResult>> {
        return unverifiedOf("zeno_getReceipt", await this.call("zeno_getReceipt", [sendHash]));
    }

    /**
     * Checks that `receipt` is the receipt of `sendHash`, that its
     * `domainId` is the domain the send's call data names, and that
     * its `sender` is the send block's address, against the send block
     * the node holds. It then checks the receipt, its return data,
     * events and outbox items against the batch Settlement accepted at
     * the client's height, and its decoded input against the send
     * block. Pass `getReceipt(...).unverified`. It does not read
     * `verified`, and the tag decides nothing
     * except that a `finalized` tag Settlement does not confirm
     * returns false. Returns true when every check passed, and false
     * when Settlement holds no entry for the batch or has not
     * finalized it for a `finalized` tag. Throws
     * GatewayVerificationError when a check fails. A returned value, a
     * `batch root` failure, and any later failure or gateway read
     * error all mean that the domain and sender checks passed. Needs
     * the `sends` and `settlement` options, and throws `Error` without
     * them and when the node has no block for `sendHash`. For a
     * ChunkedInputFinalize send it reads zeno_getReceiptProof for the
     * input's canonical encoding.
     */
    verifyReceipt(sendHash: Hex, receipt: ReceiptResult): Promise<boolean> {
        return checkReceipt(this, this.roots, this.options.sends ?? null, sendHash, receipt);
    }

    async getReceiptProof(sendHash: Hex): Promise<Unverified<ReceiptProofResult>> {
        return unverifiedOf("zeno_getReceiptProof", await this.call("zeno_getReceiptProof", [sendHash]));
    }

    /**
     * Runs the checks of zeno_getReceiptProof on `proof` (pass
     * `getReceiptProof(...).unverified`): the send's
     * call data names the result's domain; the receipt is under the
     * receiptRoot Settlement accepted for its batch at the client's
     * height; the receipt names the batch and input index; the input
     * hashes to the receipt's inputHash and is the input of
     * `sendHash`; and each event is under the receipt's eventRoot at
     * its position. It does not read `verified` or the tag. Returns
     * null when Settlement holds no entry for the batch. The result's
     * `finalized` is Settlement's flag for the batch, not the result's
     * tag. Needs the `settlement` and `sends` options, and throws
     * Error without them or when the node has no block for `sendHash`.
     * Throws GatewayVerificationError when a check fails.
     */
    verifyReceiptProof(sendHash: Hex, proof: ReceiptProofResult): Promise<ProvenReceipt | null> {
        return checkReceiptProof(this.roots, this.options.sends ?? null, sendHash, proof);
    }

    async getStateAt(domainId: number, path: Hex, tag?: Tag): Promise<Unverified<StateResult & { state: StateValue }>> {
        const result = requireRecord<StateResult>("zeno_getStateAt", await this.call("zeno_getStateAt", withTag([domainId, path], tag === undefined ? undefined : encodeTag(tag))));
        return { unverified: { ...result, state: stateValue(result.present, result.value) } };
    }

    /**
     * Verifies every proof against the returned root. The answer must
     * name the requested domain, the requested paths in order, and, for
     * a numeric tag, that batch; `verified` is not read. With a
     * Settlement source, `latest` and a left-out tag are sent as
     * Settlement's newest batch id and the root is compared with the
     * batch's entry. A `StaleAnswerError` means the client's height and
     * the gateway's last poll differ in either direction, and a
     * resolved `latest` the gateway has not indexed yet answers
     * `NotFoundError`; both are retryable.
     *
     * The answer holds each path's leaf (present with its value, or
     * absent) and the root it verified against. Without a Settlement
     * source, or for a batch Settlement does not hold, the root is the
     * gateway's: the answer is returned under `unverified` and
     * `check.rootChecked` is false.
     */
    async getProof(domainId: number, paths: Hex[], tag?: Tag): Promise<RootChecked<ProofAnswer>> {
        const method = "zeno_getProof";
        const expected = await expectBatch(method, this.roots, domainId, tag);
        const result = requireRecord<ProofResult>(method, await this.call(method, withTag([domainId, paths], expected.wire)));
        const proofs = requireProofsFor(method, result.proofs, paths.map((p) => p.toLowerCase()));
        const entry = await settlementEntryFor(method, this.roots, expected, result, (e) => checkRoot(method, e, result));
        const leaves = verifyProofs(method, result.postStateRoot, proofs);
        if (entry) checkRoot(method, entry, result);
        const answer: ProofAnswer = {
            domainId: result.domainId,
            batchId: result.batchId,
            postStateRoot: toHex(parseHash(method, "state root", result.postStateRoot).getBytes()),
            proofs: leaves.map((leaf, i) => ({
                path: leaf.path.toLowerCase(),
                present: leaf.value !== null,
                value: leaf.value === null ? null : toHex(leaf.value),
                proof: toHex(fromHex(proofs[i].proof)),
            })),
        };
        const check = { proofs: proofs.length, pathsChecked: true };
        if (entry === null) return { unverified: answer, check: { ...check, rootChecked: false } };
        return { ...answer, check: { ...check, rootChecked: true } };
    }

    async getInputs(filter: InputFilter): Promise<Unverified<Page<InputItem>>> {
        return checkPage("zeno_getInputs", filter, await this.call("zeno_getInputs", [listFilter(filter)]), inputMatches(filter));
    }

    async getEvents(filter: EventFilter): Promise<Unverified<Page<EventItem>>> {
        return checkPage("zeno_getEvents", filter, await this.call("zeno_getEvents", [listFilter(filter)]), eventMatches(filter));
    }

    async getOutbox(filter: OutboxFilter): Promise<Unverified<Page<OutboxItem>>> {
        return checkPage("zeno_getOutbox", filter, await this.call("zeno_getOutbox", [listFilter(filter)]), outboxMatches(filter));
    }

    /**
     * Checks the proof against the id asked for: the id names the
     * message's domain, batch and indexes, the message folds to the
     * answer's `outboxRoot`, and `decoded` is the message as the
     * client decodes it. With a Settlement source and a batch it
     * holds, `outboxRoot` must be the batch entry's, and `finalized`
     * and `processedOutbox` are Settlement's at one height. Without
     * either, the root is the gateway's: only `outboxId` stays at top
     * level, everything else is under `unverified`, and
     * `check.rootChecked` is false. Throws `RangeError` for an id
     * that is not 64 hex characters.
     */
    async getOutboxProof(outboxId: Hex): Promise<OutboxProofReply> {
        const id = normalizeHash("outboxId", outboxId);
        return checkOutboxProof(this.roots, id, await this.call("zeno_getOutboxProof", [id]));
    }

    /**
     * Returns the bundle after it checks that its SHA3-256 is the
     * `daHash` asked for. `domainId` and `batchId` are the gateway's
     * and stay under `unproven`. Throws `RangeError` for a hash that
     * is not 64 hex characters.
     */
    async getBundle(daHash: Hex): Promise<BundleAnswer> {
        const id = normalizeHash("daHash", daHash);
        return checkBundle(id, await this.call("zeno_getBundle", [id]));
    }

    async getReceiptSidecar(daHash: Hex): Promise<Unverified<SidecarResult>> {
        return unverifiedOf("zeno_getReceiptSidecar", await this.call("zeno_getReceiptSidecar", [daHash]));
    }

    /**
     * Runs one domain view. `params` is the view's parameter object.
     * The answer must name the requested domain and view, the proofs of
     * the paths the domain's runtime derives for the view, and, for a
     * numeric tag, that batch; `verified` is not read. With a
     * Settlement source, `latest` and a left-out tag are sent as
     * Settlement's newest batch id, the runtime comes from Settlement's
     * domain record, and the root is compared with the batch's entry. A
     * `StaleAnswerError` means the client's height and the gateway's
     * last poll differ in either direction, and a resolved `latest` the
     * gateway has not indexed yet answers `NotFoundError`; both are
     * retryable.
     */
    async read<T = unknown>(domainId: number, view: string, params?: Record<string, unknown>, tag?: Tag): Promise<RootChecked<ReadAnswer<T>>> {
        const method = "zeno_read";
        const expected = await expectBatch(method, this.roots, domainId, tag);
        const derivation = await this.derivation(domainId, expected.height);
        const paths = derivation.paths(view, params ?? {});
        const args: unknown[] = [domainId, view];
        if (params !== undefined || expected.wire !== undefined) args.push(params ?? {});
        if (expected.wire !== undefined) args.push(expected.wire);
        const result = requireRecord<ReadResult<T>>(method, await this.call(method, args));
        if (result.view !== view) {
            throw new GatewayVerificationError(method, "view binding", `the answer is for view ${show(result.view)}, not ${show(view)}`);
        }
        const proofs = requireProofsFor(method, result.proofs, (paths ?? []).map((p) => p.toString()));
        const entry = await settlementEntryFor(method, this.roots, expected, result, (e) => checkRoot(method, e, result));
        const leaves = verifyProofs(method, result.postStateRoot, proofs);
        if (entry) checkRoot(method, entry, result);
        const rebuilt = paths !== null ? (derivation.verifyView(view, params ?? {}, result, leaves) as T) : null;
        const answer: ReadAnswer<T> = {
            domainId: result.domainId,
            batchId: result.batchId,
            postStateRoot: toHex(parseHash(method, "state root", result.postStateRoot).getBytes()),
            view,
            result: rebuilt,
            unproven: paths === null ? result.result : null,
        };
        const check = { proofs: leaves.length, pathsChecked: paths !== null };
        if (entry === null) return { unverified: answer, check: { ...check, rootChecked: false } };
        return { ...answer, check: { ...check, rootChecked: true } };
    }

    /**
     * The path derivation of the domain's runtime, fixed before the
     * request.
     */
    private async derivation(domainId: number, height: number | null): Promise<PathDerivation> {
        const method = "zeno_read";
        let kind: number | string | null;
        if (this.options.settlement && height !== null) {
            let cached = this.runtimeKinds.get(domainId);
            if (!cached) {
                const source = this.options.settlement;
                cached = source.runtimeKind(domainId, height).then((value) => {
                    if (value === null) throw new GatewayVerificationError(method, "path derivation", `Settlement holds no record for domain ${show(domainId)}`);
                    return value;
                });
                this.runtimeKinds.set(domainId, cached);
                cached.catch(() => this.runtimeKinds.delete(domainId));
            }
            const value = await cached;
            kind = Object.entries(RuntimeKind).find(([, v]) => v === value)?.[0] ?? value;
        } else {
            kind = (await this.info(domainId)).unverified.runtimeKind;
        }
        const derivation = typeof kind === "string" ? pathDerivationFor(kind) : undefined;
        if (!derivation) {
            throw new GatewayVerificationError(method, "path derivation", `no path derivation is registered for runtimeKind ${show(kind)}`);
        }
        return derivation;
    }

    /**
     * A would-be receipt for a `CallL2` or `Deposit`. It is never
     * `verified`: the client overwrites `verified` with false and
     * `simulated` with true whatever the gateway sent. A gateway that
     * answers that it is restarting its simulator under a new
     * `runtimeConfig` gets one more request; a second failure is
     * thrown.
     */
    async simulate(domainId: number, input: SimulateInput, tag?: Tag): Promise<SimulateResult> {
        const method = "zeno_simulate";
        const wire = { ...input, plasmaLimit: encodeU64(input.plasmaLimit, "plasmaLimit") };
        const params = withTag([domainId, wire], tag === undefined ? undefined : encodeTag(tag));
        let result: unknown;
        try {
            result = await this.call(method, params);
        } catch (error) {
            if (!(error instanceof SimulationRetryableError) || error.reason !== "restarting") throw error;
            result = await this.call(method, params);
        }
        return { ...requireRecord<SimulateResult>(method, result), verified: false, simulated: true };
    }

    /**
     * Subscribes to `heads`, `receipt` or `events`. Returns a function
     * that unsubscribes. Needs a WebSocket connection.
     */
    async subscribe<K extends keyof SubscriptionKinds>(
        kind: K,
        params: SubscriptionKinds[K]["params"],
        handler: (result: Unverified<SubscriptionKinds[K]["result"]>) => void
    ): Promise<() => Promise<void>> {
        const source = this.options.notifications;
        if (!source) {
            throw new Error("subscribe needs a WebSocket gateway URL");
        }
        this.listen(source);

        const args: unknown[] = [kind, ...params];
        this.subscribing++;
        let id: string;
        try {
            const result = await this.call<unknown>("zeno_subscribe", args.filter((a) => a !== undefined));
            if (typeof result !== "string" || this.handlers.has(result)) {
                throw new GatewayVerificationError("zeno_subscribe", "result structure", "the subscription id is not a new string");
            }
            id = result;
        } catch (error) {
            this.subscribing--;
            if (this.subscribing === 0) this.clearEarly();
            throw error;
        }

        const deliver = (result: unknown) => (handler as (result: unknown) => void)({ unverified: result });
        this.handlers.set(id, deliver);
        const queued = this.early.get(id) ?? [];
        this.earlyCount -= queued.length;
        this.early.delete(id);
        this.subscribing--;
        // Results queued for ids no subscribe claimed are dropped once none is in flight.
        if (this.subscribing === 0) this.clearEarly();
        for (const result of queued) {
            try {
                deliver(result);
            } catch (error) {
                this.reportHandlerError(error);
            }
        }

        return async () => {
            if (!this.handlers.delete(id)) return;
            try {
                await this.call<boolean>("zeno_unsubscribe", [id]);
            } catch {
                // The connection may already be gone.
            }
        };
    }

    private listen(source: NotificationSource): void {
        if (this.stopNotifications) return;
        this.stopNotifications = source.onNotification(({ subscription, result }) => {
            const handler = this.handlers.get(subscription);
            // A notification can arrive before subscribe has stored its
            // handler, so queue it only while a subscribe is in flight.
            if (!handler && (this.subscribing === 0 || this.earlyCount >= EARLY_NOTIFICATION_LIMIT)) return;
            let decoded: unknown;
            try {
                decoded = decodeU64s("zeno_subscription", result);
                requireRecord("zeno_subscription", decoded);
            } catch (error) {
                this.reportHandlerError(error);
                return;
            }
            if (handler) {
                handler(decoded);
                return;
            }
            this.earlyCount++;
            const queued = this.early.get(subscription);
            if (queued) queued.push(decoded);
            else this.early.set(subscription, [decoded]);
        });
    }

    private clearEarly(): void {
        this.early.clear();
        this.earlyCount = 0;
    }

    private reportHandlerError(error: unknown): void {
        try {
            this.options.onError?.(error instanceof Error ? error : new Error(show(error)));
        } catch {
            // A throwing error callback must not break the subscription.
        }
    }
}

/** `latest` is the gateway's default, so a left-out tag adds no parameter. */
function withTag(params: unknown[], wire: string | undefined): unknown[] {
    return wire === undefined ? params : [...params, wire];
}

function listFilter(filter: ListFilter): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(filter)) {
        if (value === undefined) continue;
        if (key === "toBatch") out[key] = encodeTag(value as Tag);
        else if (key === "fromBatch") out[key] = encodeU64(value as number | bigint, "fromBatch");
        else out[key] = value;
    }
    return out;
}

/** Turns a state result into a value that keeps the absent and present-empty cases apart. */
export function stateValue(present: boolean, value: Hex | null): StateValue {
    if (!present) return { present: false };
    return { present: true, value: hexToBytes(value ?? "", "a state value", (detail) => new ZenoCodecError(detail)) };
}
