// Input kinds. Kinds 2 to 6 are reserved.
export const InputKind = {
    CALL_L2: 0,
    DEPOSIT: 1,
    BUY_STORAGE: 7,
    CHUNKED_INPUT_FINALIZE: 8,
} as const;

// Receipt status codes of SPEC §15.
export const ReceiptStatus = {
    SUCCESS: 0,
    REVERT: 1,
    OUT_OF_GAS: 2,
    RUNTIME_FAULT: 3,
    VALIDATION_FAILED: 4,
    RESULT_TOO_LARGE: 5,
    UNAUTHORIZED: 6,
    UNSUPPORTED_OPERATION: 7,
    STORAGE_QUOTA_EXCEEDED: 8,
} as const;

// The widest value Settlement admits for each runtimeConfig bound. A
// domain's own config is at or below it.
export const MaxReturnData = 1024 * 1024;
export const MaxExecutionResult = 1024 * 1024;
export const MaxStateValueSize = 1024 * 1024;
export const MaxEventsPerExecution = 65_535;
export const MaxEventDataSize = 1024 * 1024;
export const MaxTopicsPerEvent = 255;
export const MaxOutboxPerExecution = 255;
// A protocol constant, not a runtimeConfig bound.
export const MaxOutboxPayloadSize = 1024 * 8;

// The widest bounds Settlement admits for bundle fields.
// go-zenon constants.MaxRuntimeValueCeiling
export const MaxRuntimeValueCeiling = 1024 * 1024;
// The longest smt-v2 proof: kind 2, 256 levels.
export const MaxStateProofBytes = 8293;
// go-zenon constants.MaxChunkData
export const MaxChunkData = 1024 * 15;
// go-zenon constants.MaxBatchInputs
export const MaxBatchInputs = 64;

// The encoding decodeReceipt reads.
export const ReceiptSize = 263;

// A Settlement domain record's runtimeKind.
export const RuntimeKind = { WASM: 0, EVM: 1 } as const;

// The form byte of a bundle witness entry.
export const WitnessForm = { ABSENT: 0, VALUE: 1, LENGTH_AND_HASH: 2 } as const;
