/** Lowercase hex without a prefix, as the gateway writes bytes and hashes. */
export type Hex = string;

export type TagName = "pending" | "latest" | "finalized";
/** A tag name, or a batch id. */
export type Tag = TagName | bigint | number;

export type DomainStatus = "SYNCING" | "OK" | "INCONSISTENT";

export interface TagHead {
    batchId: bigint;
    lastInputSeq: bigint;
    postStateRoot: Hex;
    verified: boolean;
}

export interface Head {
    domainId: number;
    status: DomainStatus;
    inconsistentAt: bigint | null;
    pending: TagHead | null;
    latest: TagHead | null;
    finalized: TagHead | null;
}

export interface ProfileInfo {
    name: string;
    features: Record<string, boolean>;
    interfaceEncodings: string[];
}

export interface ViewParam {
    name: string;
    type: string;
    optional: boolean;
    maxLength?: number;
}

export interface ViewInfo {
    name: string;
    profile?: string;
    params: ViewParam[];
    result: string[];
}

export interface ChainInfo {
    domainId: number;
    networkName: string;
    chain_id: Hex | null;
    runtimeKind: string | null;
    stfSpecHash: Hex | null;
    status: DomainStatus;
    inconsistentAt: bigint | null;
    profiles: ProfileInfo[];
    views: ViewInfo[];
}

export interface BatchInput {
    globalInputIndex: bigint;
    sendHash: Hex;
    status: string;
}

export interface Batch {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    firstInputSeq: bigint;
    lastInputSeq: bigint;
    preStateRoot: Hex;
    postStateRoot: Hex;
    receiptRoot: Hex;
    outboxRoot: Hex;
    daHash: Hex;
    inputs: BatchInput[];
}

export interface ReceiptJson {
    inputIndex: bigint;
    inputHash: Hex;
    batchId: bigint;
    contractId: Hex;
    codeHash: Hex;
    status: string;
    gasUsed: bigint;
    abortCode: number;
    stateDiffHash: Hex;
    returnHash: Hex;
    eventRoot: Hex;
    eventCount: number;
    outboxRoot: Hex;
    outboxCount: number;
}

export interface EventJson {
    contractId: Hex;
    inputIndex: bigint;
    eventIndex: number;
    topics: Hex[];
    data: Hex;
}

export interface OutboxJson {
    outboxId: Hex;
    sourceContract: Hex;
    inputIndex: bigint;
    outboxIndex: number;
    kind: string;
    targetContract: Hex | null;
    recipient: string | null;
    assetId: Hex | null;
    amount: string | null;
    payload: Hex;
}

/**
 * The domain's decoded input, or null when the domain has no reader.
 * `plasmaLimit`, `bytes` and `totalSize` are `bigint`.
 */
export type DecodedInput = ({ kind: string; inputKind: number; sourceAccountBlockHash: Hex } & Record<string, unknown>) | null;

export interface ReceiptResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    tag: TagName;
    globalInputIndex: bigint;
    sendHash: Hex;
    sender: string;
    receipt: ReceiptJson;
    returnData: Hex;
    events: EventJson[];
    outbox: OutboxJson[];
    input: DecodedInput;
}

export interface EventProof {
    /** The event's canonical encoding. */
    event: Hex;
    /** Its MerkleProof against the receipt's eventRoot. */
    inclusionProof: Hex;
}

/** zeno_getReceiptProof's result: what proves one input and its events against its batch's receiptRoot. */
export interface ReceiptProofResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    tag: TagName;
    globalInputIndex: bigint;
    receiptRoot: Hex;
    /** The canonical input encoding. */
    inputData: Hex;
    /** The receipt's canonical encoding. */
    receipt: Hex;
    /** The MerkleProof of `receipt` against `receiptRoot`. */
    inclusionProof: Hex;
    events: EventProof[];
}

export interface PathProof {
    path: Hex;
    present: boolean;
    value: Hex | null;
    proof: Hex;
}

export interface StateResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    postStateRoot: Hex;
    path: Hex;
    present: boolean;
    value: Hex | null;
}

export interface ProofResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    postStateRoot: Hex;
    proofs: PathProof[];
}

/**
 * A path proof the client verified against postStateRoot. present and
 * value are the proven leaf's.
 */
export interface ProvenPathProof { path: Hex; present: boolean; value: Hex | null; proof: Hex }

/** The proven part of zeno_getProof's answer. */
export interface ProofAnswer { domainId: number; batchId: bigint; postStateRoot: Hex; proofs: ProvenPathProof[] }

export interface ReadResult<T = unknown> {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    postStateRoot: Hex;
    view: string;
    result: T;
    proofs: PathProof[];
}

/**
 * The gateway's answer after a record check. The client decoded each
 * value under a u64 key into a `bigint` and checked nothing else. A
 * value under `unverified` is wholly unverified, whatever the keys
 * beside it say: nothing inside it is the client's.
 */
export interface Unverified<T> { readonly unverified: T }

export interface ReadAnswer<T = unknown> {
    domainId: number;
    batchId: bigint;
    postStateRoot: Hex;
    view: string;
    /**
     * The result rebuilt from the proven leaves; null for a view that
     * carries no state proof.
     */
    result: T | null;
    /**
     * The gateway's result of a view that carries no state proof; null
     * for a proven view.
     */
    unproven: T | null;
}

/** A batch whose commitments equal the entry Settlement holds. */
export interface BatchAnswer {
    domainId: number;
    batchId: bigint;
    preStateRoot: Hex;
    postStateRoot: Hex;
    receiptRoot: Hex;
    outboxRoot: Hex;
    daHash: Hex;
    /** The input range and list as the gateway sent them. */
    unproven: { firstInputSeq: bigint; lastInputSeq: bigint; inputs: BatchInput[] };
}

/**
 * getBatch's answer: proven when Settlement's entry was compared, else
 * the gateway's word.
 */
export type BatchResult =
    | (BatchAnswer & { check: { rootChecked: true } })
    | (Unverified<Batch> & { check: { rootChecked: false } });

export interface InputItem {
    globalInputIndex: bigint;
    batchId: bigint;
    verified: boolean;
    sendHash: Hex;
    sender: string;
    inputKind: number;
    receipt: { status: string; contractId: Hex; gasUsed: bigint; abortCode: number };
    input: DecodedInput;
}

export type EventItem = EventJson & { batchId: bigint; verified: boolean };
export type OutboxItem = OutboxJson & { batchId: bigint; verified: boolean };

export interface Page<T> {
    domainId: number;
    batchId: bigint | null;
    verified: boolean;
    items: T[];
    nextCursor: string | null;
}

/** Filter members shared by every list method. */
export interface ListFilter {
    domainId: number;
    fromBatch?: number | bigint;
    toBatch?: Tag;
    limit?: number;
    cursor?: string | null;
}

export interface InputFilter extends ListFilter {
    contractId?: Hex;
    sender?: string;
    inputKind?: number;
}

export interface EventFilter extends ListFilter {
    contractId?: Hex;
    /** Up to four entries matched by position. A null entry matches any topic. */
    topics?: (Hex | null)[];
}

export interface OutboxFilter extends ListFilter {
    recipient?: string;
}

export interface OutboxProofResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    tag: TagName;
    outboxId: Hex;
    outboxRoot: Hex;
    message: Hex;
    inclusionProof: Hex;
    decoded: OutboxJson;
    processedOutbox: boolean;
}

/**
 * A zeno_getOutboxProof answer whose root Settlement's entry
 * confirmed.
 */
export interface OutboxProofAnswer {
    domainId: number;
    batchId: bigint;
    outboxId: Hex;
    outboxRoot: Hex;
    message: Hex;
    inclusionProof: Hex;
    /** The message decoded from message. */
    decoded: OutboxJson;
    /** Settlement's finality at the check's height. */
    finalized: boolean;
    /** Settlement's processedOutbox at the same height. */
    processedOutbox: boolean;
}

/**
 * getOutboxProof's answer. Without a root Settlement confirmed, the
 * message, its decoding and the proof fold only to the gateway's own
 * root, so only the id the caller asked for stays at top level and
 * the rest is the gateway's word.
 */
export type OutboxProofReply =
    | (OutboxProofAnswer & { check: { rootChecked: true } })
    | ({ outboxId: Hex }
        & Unverified<{
            domainId: number;
            batchId: bigint;
            outboxRoot: Hex;
            message: Hex;
            inclusionProof: Hex;
            decoded: OutboxJson;
        }>
        & { check: { rootChecked: false } });

export interface BundleAnswer {
    daHash: Hex;
    bundle: Hex;
    unproven: { domainId: number; batchId: bigint };
    check: { hashChecked: true };
}

export interface BundleResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    daHash: Hex;
    bundle: Hex;
}

export interface SidecarResult {
    domainId: number;
    batchId: bigint;
    verified: boolean;
    daHash: Hex;
    sidecar: Hex;
}

export interface SimulateInput {
    kind: "CallL2" | "Deposit";
    sender: string;
    targetContract: Hex;
    /** Hex, CallL2 only. */
    payload?: Hex;
    deposit?: { asset: Hex; amount: string };
    plasmaLimit: number | bigint;
}

export interface StateDiffJson {
    path: Hex;
    /** Null deletes. An empty string is present-empty. */
    value: Hex | null;
}

export interface SimulateResult {
    domainId: number;
    batchId: bigint;
    postStateRoot: Hex;
    verified: false;
    simulated: true;
    inputIndex: bigint;
    momentumHeight: bigint;
    momentumTime: bigint;
    momentumHash: Hex;
    status: string;
    gasUsed: bigint;
    abortCode: number;
    contractId: Hex;
    codeHash: Hex;
    returnData: Hex;
    events: EventJson[];
    outbox: (Omit<OutboxJson, "outboxId"> & { outboxId: null })[];
    stateDiff: StateDiffJson[];
}

export type HeadsNotification = Head;

export interface ReceiptNotification {
    domainId: number;
    batchId: bigint;
    daHash: Hex;
    sendHash: Hex;
    tag: TagName;
    verified: boolean;
    removed: boolean;
}

export interface EventsNotification {
    domainId: number;
    batchId: bigint;
    daHash: Hex;
    verified: boolean;
    removed: boolean;
    count: number;
}

export interface SubscriptionKinds {
    heads: { params: [domainId: number]; result: HeadsNotification };
    receipt: { params: [sendHash: Hex]; result: ReceiptNotification };
    events: { params: [filter: { domainId: number; contractId?: Hex; topics?: (Hex | null)[] }, tag?: "latest" | "pending"]; result: EventsNotification };
}

/**
 * A state value with the SPEC 13.6 distinction kept: `{ present: false }`
 * is an absent key, and `{ present: true, value }` with an empty value is
 * present-empty.
 */
export type StateValue = { present: true; value: Uint8Array } | { present: false };
