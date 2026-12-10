import { expect } from "chai";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Address, Hash, TokenStandard, settlement } from "znn-typescript-sdk";
import {
    CanonicalInput,
    OutboxKind,
    ZenoCodecError,
    ZenoWriter,
    decodeBundle,
    decodeExecutionResult,
    decodeMetadata,
    decodeOutboxMessage,
    decodeReceipt,
    encodeDeployCall,
    encodeInput,
    encodeMetadata,
    encodeTransferOwnershipCall,
    encodeUpgradeCall,
    inputHash,
    merkleRoot,
    sha3,
} from "../src/index.js";
import type { OutboxMessage } from "../src/index.js";
import { concat } from "../src/bytes.js";

// Asset ids are implemented by go-zenon, so the znn SDK owns them. The
// conformance vectors still check that implementation.
const { assetIdFromZts, ztsFromAssetId } = settlement;

interface Vector {
    id: string;
    [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const SOURCE_SHA256 = "2a111bb7570eacb9732396c271aa8d0a1b1280338d46255540ea034f00b09074";
const source = readFileSync(new URL("./fixtures/serialization-conformance-v1.json", import.meta.url), "utf8");
const suite = JSON.parse(source);
const vectors: Vector[] = suite.vectors;
const runtimeConfigs: Record<string, Record<string, number>> = suite.runtime_configs;

const bytes = (hexString: string) => Uint8Array.from(Buffer.from(hexString, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const NO_COMMITMENT_READER =
    "the client reads no BatchCommitment; znn-typescript-sdk owns its decoder";
const NO_RUNTIME_CONFIG_CODEC =
    "the client neither encodes nor decodes a RuntimeConfig; znn-typescript-sdk owns that codec";
const NO_INPUT_CHAIN = "the client builds no InputRecord and folds no input chain";
const NO_PUBLIC_OUTPUTS = "no TypeScript client builds or reads PublicOutputs";
const SKIPPED = new Map<string, string>([
    ["CV-COMMIT-1", NO_COMMITMENT_READER],
    ["CV-COMMIT-2", NO_COMMITMENT_READER],
    ["CV-COMMIT-3", NO_COMMITMENT_READER],
    ["CV-COMMIT-4", NO_COMMITMENT_READER],
    ["CV-COMMIT-5", NO_COMMITMENT_READER],
    ["CV-COMMIT-6", NO_COMMITMENT_READER],
    ["CV-COMMIT-7", NO_COMMITMENT_READER],
    ["CV-ASSETFLOW-1", NO_COMMITMENT_READER],
    ["CV-ASSETFLOW-2", NO_COMMITMENT_READER],
    ["CV-RUNTIMECONFIG-1", NO_RUNTIME_CONFIG_CODEC],
    ["CV-RUNTIMECONFIG-2", NO_RUNTIME_CONFIG_CODEC],
    ["CV-INPUTRECORD-1", NO_INPUT_CHAIN],
    ["CV-INPUTCHAIN-1", NO_INPUT_CHAIN],
    ["CV-INPUTCHAIN-2", NO_INPUT_CHAIN],
    ["CV-INPUTCHAIN-3", NO_INPUT_CHAIN],
    ["CV-PUBLICOUTPUTS-1", NO_PUBLIC_OUTPUTS],
    ["CV-PUBLICOUTPUTS-2", NO_PUBLIC_OUTPUTS],
    ["CV-PUBLICOUTPUTS-3", NO_PUBLIC_OUTPUTS],
    ["CV-PUBLICOUTPUTS-4", NO_PUBLIC_OUTPUTS],
    ["CV-PUBLICOUTPUTS-5", NO_PUBLIC_OUTPUTS],
    [
        "CV-INPUT-1",
        "the client encodes inputs under no runtime config; the domain's max_chunked_payload binds at Settlement and the executor",
    ],
]);

// settlement.outboxProofRoot is the SDK's SPEC §27.3 MerkleProof fold. The
// SDK owns it because go-zenon verifies relay proofs with it.
const foldsTo = (root: string, element: Uint8Array, proof: Uint8Array): boolean => {
    try {
        return settlement.outboxProofRoot(element, proof).toString() === root;
    } catch {
        return false;
    }
};

const noCheck = (v: Vector): never => {
    throw new Error(`no ${v.expect} check for ${v.structure}`);
};

const rejectsAll = (v: Vector, decode: (data: Uint8Array) => unknown) => {
    const cases: { name: string; encoded_hex: string }[] = v.rejected
        ? v.rejected.map((c: Vector) => ({ name: c.case, encoded_hex: c.encoded_hex }))
        : [{ name: v.id, encoded_hex: v.encoded_hex }];
    for (const c of cases) {
        expect(() => decode(bytes(c.encoded_hex)), c.name).to.throw(ZenoCodecError);
    }
};

const buildDeployerCall = (fields: Vector): Uint8Array => {
    const contractId = Hash.parse(fields.contract_id_hex);
    if (fields.op === 0) return encodeDeployCall(decodeMetadata(bytes(fields.metadata_hex)), bytes(fields.bytecode_hex));
    if (fields.op === 1) return encodeUpgradeCall(contractId, bytes(fields.bytecode_hex));
    if (fields.op === 2) return encodeTransferOwnershipCall(contractId, Address.fromCore(bytes(fields.metadata_hex)));
    throw new Error(`no encoder for op ${fields.op}`);
};

const CHECKS = new Map<string, (v: Vector) => void>([
    ["ContractMetadata", (v) => {
        if (v.expect === "accept") {
            const decoded = decodeMetadata(bytes(v.encoded_hex));
            expect(decoded.upgradePolicy).to.equal(v.fields.upgrade_policy);
            expect(hex(decoded.owner.getBytes())).to.equal(v.fields.owner_hex);
            expect(hex(encodeMetadata(decoded))).to.equal(v.encoded_hex);
        } else if (v.expect === "reject") {
            for (const bad of v.rejected) {
                expect(() => decodeMetadata(bytes(bad.encoded_hex)), bad.reject_reason).to.throw(ZenoCodecError);
            }
        } else noCheck(v);
    }],
    ["AssetID", (v) => {
        if (v.expect === "accept") {
            const zts = TokenStandard.parse(v.zts_bech32);
            expect(hex(zts.core)).to.equal(v.zts_hex);
            expect(assetIdFromZts(zts).toString()).to.equal(v.asset_id_hex);
            expect(ztsFromAssetId(Hash.parse(v.asset_id_hex)).toString()).to.equal(v.zts_bech32);
        } else if (v.expect === "reject") {
            for (const bad of v.rejected_asset_ids_hex) {
                expect(() => ztsFromAssetId(Hash.parse(bad)), bad).to.throw();
            }
        } else noCheck(v);
    }],
    ["OutboxMessage", (v) => {
        if (v.expect === "reject") {
            rejectsAll(v, decodeOutboxMessage);
            return;
        }
        if (v.expect !== "accept") noCheck(v);
        const m = decodeOutboxMessage(bytes(v.encoded_hex));
        if (m.kind !== OutboxKind.L1_BURN) throw new Error(`${v.id} decoded to kind ${m.kind}`);
        expect(v.fields.kind).to.equal(OutboxKind.L1_BURN);
        expect(hex(m.sourceContract.getBytes())).to.equal(v.fields.source_contract_hex);
        expect(m.inputIndex).to.equal(BigInt(v.fields.input_index));
        expect(m.outboxIndex).to.equal(v.fields.outbox_index);
        expect(hex(m.assetId.getBytes())).to.equal(v.fields.asset_id_hex);
        expect(m.amount).to.equal(BigInt(v.fields.amount));
        expect(hex(m.payload)).to.equal(v.fields.payload_hex);
        expect(hex(encodeOutbox(m))).to.equal(v.encoded_hex);
    }],
    ["ExecutionResult", (v) => {
        // The vector rejects 34 outbox messages under a domain's
        // default max_outbox_per_execution of 32. The client decodes
        // under the widest config (255), which admits them.
        if (v.id === "CV-RESULT-OUTBOX-2") {
            expect(decodeExecutionResult(bytes(v.encoded_hex)).outbox).to.have.length(34);
        } else if (v.expect === "accept") decodeExecutionResult(bytes(v.encoded_hex));
        else if (v.expect === "reject") rejectsAll(v, decodeExecutionResult);
        else noCheck(v);
    }],
    ["Input", (v) => {
        if (v.expect !== "accept") noCheck(v);
        for (const input of v.inputs) {
            const encoded = bytes(input.encoded_hex);
            if (input.kind === "Retired") {
                // A retired kind has no canonical form; its hash
                // covers the 33-byte prefix of the payload.
                expect(encoded, input.kind).to.have.length(33);
                expect(input.payload_hex.startsWith(input.encoded_hex), input.kind).to.equal(true);
                expect(hex(sha3(encoded)), input.kind).to.equal(input.input_hash_hex);
                continue;
            }
            const sourceHash = new Hash(Buffer.from(encoded.slice(1, 33)));
            const rebuilt = encodeInput(sourceHash, parseInput(input.kind, encoded));
            expect(hex(rebuilt), input.kind).to.equal(input.encoded_hex);
            expect(inputHash(sourceHash, parseInput(input.kind, encoded)).toString(), input.kind)
                .to.equal(input.input_hash_hex);
        }
    }],
    ["MerkleProof", (v) => {
        if (v.expect === "reject") {
            for (const bad of v.rejected) {
                expect(foldsTo(bad.root, bytes(bad.element_hex), bytes(bad.proof_hex)), bad.case).to.equal(false);
            }
        } else if (v.expect === "accept") {
            const elements: Uint8Array[] = v.elements_hex.map(bytes);
            expect(merkleRoot(elements).toString()).to.equal(v.root);
            v.proofs_hex.forEach((proofHex: string, i: number) => {
                const proof = bytes(proofHex);
                expect(foldsTo(v.root, elements[i], proof), `proof ${i}`).to.equal(true);
                const flipped = Uint8Array.from(proof);
                flipped[flipped.length - 1] ^= 0x01;
                expect(foldsTo(v.root, elements[i], flipped), `flipped proof ${i}`).to.equal(false);
            });
            expect(v.prefix_proofs_hex).to.have.length(v.prefix_length);
            expect(merkleRoot(elements.slice(0, v.prefix_length)).toString()).to.equal(v.prefix_root);
            v.prefix_proofs_hex.forEach((proofHex: string, i: number) => {
                expect(foldsTo(v.prefix_root, elements[i], bytes(proofHex)), `prefix proof ${i}`).to.equal(true);
            });
        } else noCheck(v);
    }],
    ["DeployerCall", (v) => {
        if (v.expect === "accept") {
            for (const call of v.calls) {
                expect(hex(buildDeployerCall(call.fields)), call.case).to.equal(call.encoded_hex);
            }
        } else if (v.expect === "reject") {
            for (const bad of v.rejected) {
                if (bad.case === "transfer_owner_19_bytes") {
                    const owner = new Address("z", Buffer.from(bad.fields.metadata_hex, "hex"));
                    expect(() => encodeTransferOwnershipCall(Hash.parse(bad.fields.contract_id_hex), owner), bad.case)
                        .to.throw(ZenoCodecError);
                } else if (
                    ["op_3", "deploy_with_contract_id", "upgrade_with_metadata", "transfer_with_bytecode", "trailing_byte"].includes(bad.case)
                ) {
                    // Each encoder fixes its op, writes a zero
                    // contract_id for a deploy, empty metadata for an
                    // upgrade and empty bytecode for a transfer, and
                    // adds no trailing byte.
                    continue;
                } else throw new Error(`no check for DeployerCall case ${bad.case}`);
            }
        } else noCheck(v);
    }],
    ["BundleInputRecord", (v) => {
        if (v.id === "CV-BUNDLE-5") {
            // The vector rejects chunk data above its named config's
            // max_chunked_payload. The client decodes under the widest
            // config, which admits it.
            const records = decodeBundle(bytes(v.bundle_hex));
            expect(records).to.have.length(1);
            expect(hex(records[0].inputData)).to.equal(v.input_hex);
            expect(hex(records[0].chunkData!)).to.equal(v.chunk_data_hex);
            expect(records[0].chunkData!.length).to.be.greaterThan(runtimeConfigs[v.runtime_config].max_chunked_payload);
            return;
        }
        if (v.expect === "reject") {
            for (const bad of v.rejected) {
                if (bad.refused_by === "decoder") {
                    expect(() => decodeBundle(bytes(bad.bundle_hex)), bad.case).to.throw(ZenoCodecError);
                } else if (bad.refused_by === "pre_state_replayer" || bad.refused_by === "re_executing_replayer") {
                    // The client does not replay a bundle against a
                    // pre-state.
                    continue;
                } else throw new Error(`no check for refuser ${bad.refused_by}`);
            }
            return;
        }
        if (v.expect !== "accept") noCheck(v);
        const bundle = bytes(v.bundle_hex);
        const records = decodeBundle(bundle);
        expect(records).to.have.length(v.records.length);
        v.records.forEach((want: Vector, i: number) => {
            const got = records[i];
            expect(got.globalInputIndex, `record ${i}`).to.equal(BigInt(want.global_input_index));
            expect(hex(got.inputData), `record ${i} input`).to.equal(want.input_hex);
            expect(hex(got.executionResult), `record ${i} result`).to.equal(want.execution_result_hex);
            const result = decodeExecutionResult(got.executionResult);
            expect(got.witnesses.map((w) => w.key.toString()), `record ${i} keys`).to.deep.equal(want.observed_keys ?? []);
            expect(got.witnesses.map((w) => w.form), `record ${i} forms`).to.deep.equal(want.witness_forms ?? []);
            expect(got.chunkData ? hex(got.chunkData) : null, `record ${i} chunk`)
                .to.equal(want.chunk_data_hex ?? null);
            if (i === 0 && v.pre_state_root) expect(result.preStateRoot.toString()).to.equal(v.pre_state_root);
        });
        expect(hex(sha3(bundle))).to.equal(v.expected_da_hash);
    }],
]);

describe("serialization-conformance-v1", () => {
    it("is the vendored copy of the specification artifact", () => {
        expect(createHash("sha256").update(source).digest("hex")).to.equal(SOURCE_SHA256);
    });

    it("skips only vectors in the suite and leaves none unhandled", () => {
        const unhandled = vectors.filter((v) => !CHECKS.has(v.structure)).map((v) => v.id);
        expect(unhandled.filter((id) => !SKIPPED.has(id))).to.deep.equal([]);
        const ids = new Set(vectors.map((v) => v.id));
        expect([...SKIPPED.keys()].filter((id) => !ids.has(id))).to.deep.equal([]);
    });

    for (const v of vectors) {
        const title = `${v.id} (${v.structure}, ${v.expect})`;
        const reason = SKIPPED.get(v.id);
        if (reason) {
            it.skip(`${title}: ${reason}`);
            continue;
        }
        it(title, () => {
            const check = CHECKS.get(v.structure);
            if (!check) throw new Error(`no check for structure ${v.structure}`);
            check(v);
        });
    }
});

// Reads the tail fields of a vector's canonical input back into a CanonicalInput.
function parseInput(kind: string, encoded: Uint8Array): CanonicalInput {
    const tail = encoded.slice(33);
    const h = (offset: number) => new Hash(Buffer.from(tail.slice(offset, offset + 32)));
    const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    const u256 = (offset: number) => BigInt("0x" + hex(tail.slice(offset, offset + 32)));
    switch (kind) {
        case "CallL2": {
            const len = view.getUint32(104, false);
            return {
                kind: 0, targetContract: h(0), plasmaLimit: view.getBigUint64(32, false),
                depositAsset: h(40), depositAmount: u256(72), payload: tail.slice(108, 108 + len),
            };
        }
        case "Deposit":
            return {
                kind: 1, targetContract: h(0), plasmaLimit: view.getBigUint64(32, false),
                depositAsset: h(40), depositAmount: u256(72),
            };
        case "BuyStorage":
            return { kind: 7, contractId: h(0), bytes: view.getBigUint64(32, false) };
        case "ChunkedInputFinalize":
            return {
                kind: 8, targetContract: h(0), plasmaLimit: view.getBigUint64(32, false),
                payloadHash: h(40), totalSize: view.getBigUint64(72, false), chunksHash: h(80),
            };
        default:
            throw new Error(`unknown kind ${kind}`);
    }
}

const EXECUTION_SOURCE_SHA256 = "1735ab3a9000dde91c43fdfeff0f804143bf0d9711a802c48d042b7f5b1ad643";
const executionSource = readFileSync(new URL("./fixtures/execution-conformance-v1.json", import.meta.url), "utf8");

const executionVectors: Vector[] = JSON.parse(executionSource).vectors;
const executionVector = (id: string): Vector => {
    const v = executionVectors.find((x) => x.id === id);
    if (!v) throw new Error(`missing vector ${id}`);
    return v;
};

// A ContractEffects blob with an empty state diff is an ExecutionResult
// without the two 32-byte state roots that follow its globalInputIndex,
// which ends at offset 10. Zero roots make it a blob the decoder reads.
const effectsAsResult = (effectsHex: string): Uint8Array => {
    const b = bytes(effectsHex);
    return concat([b.subarray(0, 10), new Uint8Array(64), b.subarray(10)]);
};

const BURN_ASSET = "00".repeat(22) + "0102030405060708090a";
const BURN_SOURCE = "33".repeat(32);

const encodeOutbox = (m: OutboxMessage): Uint8Array => {
    const w = new ZenoWriter().bytes32(m.sourceContract.getBytes()).u64(m.inputIndex).u32(m.outboxIndex);
    if (m.kind === OutboxKind.L2_DELIVERY) {
        w.u8(m.kind).bytes32(m.targetContract.getBytes());
    } else if (m.kind === OutboxKind.L1_WITHDRAWAL) {
        w.u8(m.kind).address(m.recipient.getBytes()).bytes32(m.assetId.getBytes()).u256(m.amount);
    } else {
        w.u8(m.kind).bytes32(m.assetId.getBytes()).u256(m.amount);
    }
    return w.bytes(m.payload).finish();
};

describe("execution-conformance-v1 burns", () => {
    it("is the vendored copy of the executor's artifact", () => {
        expect(createHash("sha256").update(executionSource).digest("hex")).to.equal(EXECUTION_SOURCE_SHA256);
    });

    const burnsOf = (id: string) => {
        const v = executionVector(id);
        const outbox = decodeExecutionResult(effectsAsResult(v.contract_effects_blob_hex)).outbox;
        return { v, outbox };
    };
    const expectBurn = (m: OutboxMessage, v: Vector, outboxIndex: number, amount: bigint) => {
        expect(m.kind).to.equal(OutboxKind.L1_BURN);
        if (m.kind !== OutboxKind.L1_BURN) return;
        expect(m.assetId.toString()).to.equal(BURN_ASSET);
        expect(m.sourceContract.toString()).to.equal(BURN_SOURCE);
        expect(m.inputIndex).to.equal(BigInt(v.global_input_index));
        expect(m.outboxIndex).to.equal(outboxIndex);
        expect(m.amount).to.equal(amount);
        expect(m.payload.length).to.equal(0);
        expect(m).to.not.have.property("recipient");
    };

    it("decodes the burns of CV-RELAY-3 and CV-CUSTODY-7", () => {
        for (const [id, amount] of [["CV-RELAY-3", 0n], ["CV-CUSTODY-7", 300n]] as const) {
            const { v, outbox } = burnsOf(id);
            expect(outbox, id).to.have.length(1);
            expectBurn(outbox[0], v, 0, amount);
        }
    });

    it("decodes a withdrawal then a burn in CV-CUSTODY-8 and CV-CAP-13", () => {
        for (const id of ["CV-CUSTODY-8", "CV-CAP-13"]) {
            const { v, outbox } = burnsOf(id);
            expect(outbox, id).to.have.length(2);
            expect(outbox[0].kind).to.equal(OutboxKind.L1_WITHDRAWAL);
            if (outbox[0].kind === OutboxKind.L1_WITHDRAWAL) expect(outbox[0].amount).to.equal(600n);
            expectBurn(outbox[1], v, 1, 401n);
        }
    });

    it("matches CV-CUSTODY-7's execution result and receipt root", () => {
        const v = executionVector("CV-CUSTODY-7");
        const result = decodeExecutionResult(bytes(v.execution_result_blob_hex));
        expect(result.outbox).to.have.length(1);
        expectBurn(result.outbox[0], v, 0, 300n);
        const encoding = encodeOutbox(result.outbox[0]);
        expect(v.execution_result_blob_hex).to.contain(hex(encoding));
        expect(merkleRoot([encoding]).toString()).to.equal(v.receipt.outbox_root);
        const receipt = decodeReceipt(bytes(v.receipt_hex));
        expect(receipt.outboxRoot.toString()).to.equal(v.receipt.outbox_root);
        expect(receipt.outboxCount).to.equal(1);
    });

    it("rejects a burn over a non-canonical asset id", () => {
        for (const id of ["CV-DECODE-7", "CV-DECODE-15"]) {
            const v = executionVector(id);
            expect(() => decodeExecutionResult(effectsAsResult(v.contract_effects_blob_hex)), id)
                .to.throw(ZenoCodecError, /non-canonical AssetID/);
        }
    });

    it("re-encodes the outbox of every vector with an execution result to its receipt's root", () => {
        const withResult = executionVectors.filter((v) => v.execution_result_blob_hex && v.receipt);
        expect(withResult.length).to.be.greaterThan(0);
        for (const v of withResult) {
            const outbox = decodeExecutionResult(bytes(v.execution_result_blob_hex)).outbox;
            expect(outbox.length, `${v.id} count`).to.equal(v.receipt.outbox_count);
            expect(merkleRoot(outbox.map(encodeOutbox)).toString(), `${v.id} root`).to.equal(v.receipt.outbox_root);
        }
    });
});

describe("execution-conformance-v1 burn refusals", () => {
    // The executor decodes a burn at a fixed 113 bytes and refuses a
    // bad kind, a non-canonical asset, a non-empty payload, a short
    // read and a trailing byte (zeno-executor's
    // internal/codec/outbox.go).
    const KIND_AT = 44;
    const ASSET_AT = 45;
    const AMOUNT_AT = 77;
    const PAYLOAD_AT = 109;
    const real = (): Uint8Array => {
        const v = executionVector("CV-CUSTODY-7");
        return encodeOutbox(decodeExecutionResult(bytes(v.execution_result_blob_hex)).outbox[0]);
    };
    const edited = (edit: (b: Uint8Array) => void): Uint8Array => {
        const b = real().slice();
        edit(b);
        return b;
    };

    it("takes the executor's burn at its fixed length and encodes it back", () => {
        const b = real();
        expect(b.length).to.equal(113);
        const m = decodeOutboxMessage(b);
        expect(m.kind).to.equal(OutboxKind.L1_BURN);
        expect(hex(encodeOutbox(m))).to.equal(hex(b));
    });

    it("takes the zero and the largest amount", () => {
        for (const fill of [0x00, 0xff]) {
            const m = decodeOutboxMessage(edited((b) => b.fill(fill, AMOUNT_AT, PAYLOAD_AT)));
            expect(m.kind).to.equal(OutboxKind.L1_BURN);
            if (m.kind === OutboxKind.L1_BURN) expect(m.amount).to.equal(fill === 0 ? 0n : (1n << 256n) - 1n);
        }
    });

    it("refuses every strict prefix and a trailing byte", () => {
        const b = real();
        for (let n = 0; n < b.length; n++) {
            expect(() => decodeOutboxMessage(b.subarray(0, n)), `prefix ${n}`).to.throw(ZenoCodecError);
        }
        expect(() => decodeOutboxMessage(concat([b, Uint8Array.of(0)]))).to.throw(ZenoCodecError, /trailing/);
    });

    it("refuses a non-zero byte in any of the asset id's 22 leading bytes", () => {
        for (let i = 0; i < 22; i++) {
            expect(() => decodeOutboxMessage(edited((b) => { b[ASSET_AT + i] = 1; })), `asset byte ${i}`)
                .to.throw(ZenoCodecError, /non-canonical AssetID/);
        }
    });

    it("refuses every payload length prefix other than zero", () => {
        for (const prefix of [1, 0xff, 0x0100, 0x00010000, 0x01000000, 0xffffffff]) {
            const b = real();
            const forged = concat([b.subarray(0, PAYLOAD_AT), new Uint8Array(4), Uint8Array.of(0xff)]);
            new DataView(forged.buffer).setUint32(PAYLOAD_AT, prefix, false);
            expect(() => decodeOutboxMessage(forged), `prefix ${prefix}`).to.throw(ZenoCodecError, /empty payload/);
        }
    });

    it("refuses kinds the executor does not define", () => {
        for (const kind of [3, 4, 127, 255]) {
            expect(() => decodeOutboxMessage(edited((b) => { b[KIND_AT] = kind; })), `kind ${kind}`)
                .to.throw(ZenoCodecError, new RegExp(`invalid outbox kind ${kind}`));
        }
    });

    it("fails the drift pin on a changed byte of the vendored file", () => {
        const pinned = (text: string) => createHash("sha256").update(text).digest("hex") === EXECUTION_SOURCE_SHA256;
        expect(pinned(executionSource)).to.equal(true);
        for (const at of [0, Math.floor(executionSource.length / 2), executionSource.length - 1]) {
            const flipped = executionSource.slice(0, at) + String.fromCharCode(executionSource.charCodeAt(at) ^ 1) + executionSource.slice(at + 1);
            expect(pinned(flipped), `byte ${at}`).to.equal(false);
        }
        expect(pinned(executionSource + "\n")).to.equal(false);
    });
});
