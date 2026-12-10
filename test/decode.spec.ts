import { expect } from "chai";
import { readFileSync } from "node:fs";
import { sha3_256 } from "@noble/hashes/sha3";
import { Hash, ZNN_ZTS, settlement } from "znn-typescript-sdk";
import {
    OutboxKind,
    ZenoCodecError,
    ZenoReader,
    ZenoWriter,
    decodeBundle,
    decodeDeployReturnData,
    decodeEvent,
    decodeExecutionResult,
    decodeOutboxMessage,
    decodeReceipt,
    decodeRevertData,
    decodeUpgradeReturnData,
    encodeInput,
    InputKind,
    ReceiptStatus,
} from "../src/index.js";
import { concat } from "../src/bytes.js";

const { assetIdFromZts } = settlement;

const b32 = (n: number) => new Uint8Array(32).fill(n);
const addr = (n: number) => new Uint8Array(20).fill(n);

describe("settlement decoders", () => {
    it("decodes a Receipt with a signed abort code", () => {
        const data = new ZenoWriter()
            .u16(1).u64(5n).bytes32(b32(1)).u64(2n).bytes32(b32(3)).bytes32(b32(4))
            .u8(ReceiptStatus.REVERT).u64(900n).i32(-7)
            .bytes32(b32(0)).bytes32(b32(5)).bytes32(b32(0)).u32(0).bytes32(b32(0)).u32(0)
            .finish();

        const receipt = decodeReceipt(data);
        expect(receipt.inputIndex).to.equal(5n);
        expect(receipt.status).to.equal(ReceiptStatus.REVERT);
        expect(receipt.gasUsed).to.equal(900n);
        expect(receipt.abortCode).to.equal(-7);
        expect(receipt.returnHash.toString()).to.equal("05".repeat(32));
    });

    it("rejects a Receipt whose version is not 1 before reading another field", () => {
        const receipt = (version: number) => new ZenoWriter()
            .u16(version).u64(0n).bytes32(b32(0)).u64(0n).bytes32(b32(0)).bytes32(b32(0))
            .u8(0).u64(0n).i32(0)
            .bytes32(b32(0)).bytes32(b32(0)).bytes32(b32(0)).u32(0).bytes32(b32(0)).u32(0)
            .finish();
        expect(() => decodeReceipt(receipt(0))).to.throw(ZenoCodecError, /unknown Receipt version 0/);
        expect(() => decodeReceipt(receipt(2))).to.throw(ZenoCodecError, /unknown Receipt version 2/);
        expect(() => decodeReceipt(Uint8Array.of(0, 2))).to.throw(ZenoCodecError, /unknown Receipt version 2/);
        expect(() => decodeReceipt(new Uint8Array())).to.throw(ZenoCodecError);
    });

    it("refuses a receipt status above 8", () => {
        const receipt = (status: number) => new ZenoWriter()
            .u16(1).u64(0n).bytes32(b32(0)).u64(0n).bytes32(b32(0)).bytes32(b32(0))
            .u8(status).u64(0n).i32(0)
            .bytes32(b32(0)).bytes32(b32(0)).bytes32(b32(0)).u32(0).bytes32(b32(0)).u32(0)
            .finish();
        expect(decodeReceipt(receipt(8)).status).to.equal(8);
        expect(() => decodeReceipt(receipt(9))).to.throw(ZenoCodecError, /receipt status 9/);
    });

    it("rejects a Receipt with trailing bytes", () => {
        const data = new ZenoWriter()
            .u16(1).u64(0n).bytes32(b32(0)).u64(0n).bytes32(b32(0)).bytes32(b32(0))
            .u8(0).u64(0n).i32(0)
            .bytes32(b32(0)).bytes32(b32(0)).bytes32(b32(0)).u32(0).bytes32(b32(0)).u32(0)
            .u8(0)
            .finish();
        expect(() => decodeReceipt(data)).to.throw(ZenoCodecError);
    });

    describe("OutboxMessage", () => {
        it("decodes an L2 delivery", () => {
            const data = new ZenoWriter()
                .bytes32(b32(1)).u64(2n).u32(0).u8(0).bytes32(b32(9)).bytes(Uint8Array.of(1, 2))
                .finish();
            const message = decodeOutboxMessage(data);
            expect(message.kind).to.equal(OutboxKind.L2_DELIVERY);
            expect(Array.from(message.payload)).to.deep.equal([1, 2]);
        });

        it("decodes an L1 withdrawal", () => {
            const data = new ZenoWriter()
                .bytes32(b32(1)).u64(2n).u32(0).u8(1)
                .address(addr(7)).bytes32(assetIdFromZts(ZNN_ZTS).getBytes()).u256(55n).bytes(new Uint8Array())
                .finish();
            const message = decodeOutboxMessage(data);
            expect(message.kind).to.equal(OutboxKind.L1_WITHDRAWAL);
            if (message.kind === OutboxKind.L1_WITHDRAWAL) {
                expect(message.amount).to.equal(55n);
            }
        });

        it("rejects an unknown kind before reading any body", () => {
            for (const kind of [3, 255]) {
                const data = new ZenoWriter()
                    .bytes32(b32(1)).u64(2n).u32(0).u8(kind)
                    .bytes32(assetIdFromZts(ZNN_ZTS).getBytes()).u256(55n).bytes(new Uint8Array())
                    .finish();
                expect(() => decodeOutboxMessage(data)).to.throw(ZenoCodecError, new RegExp(`invalid outbox kind ${kind}`));
            }
        });

        describe("an L1 burn", () => {
            const head = () => new ZenoWriter().bytes32(b32(1)).u64(2n).u32(0).u8(2);
            const burn = head().bytes32(assetIdFromZts(ZNN_ZTS).getBytes()).u256(55n).bytes(new Uint8Array()).finish();

            it("decodes", () => {
                const message = decodeOutboxMessage(burn);
                expect(message.kind).to.equal(OutboxKind.L1_BURN);
                if (message.kind === OutboxKind.L1_BURN) {
                    expect(message.amount).to.equal(55n);
                    expect(message.assetId.toString()).to.equal(assetIdFromZts(ZNN_ZTS).toString());
                    expect(message.payload.length).to.equal(0);
                }
            });

            it("rejects a non-empty payload on its length prefix", () => {
                const asset = assetIdFromZts(ZNN_ZTS).getBytes();
                const one = head().bytes32(asset).u256(55n).u32(1).finish();
                const huge = head().bytes32(asset).u256(55n).u32(0xffffffff).finish();
                expect(() => decodeOutboxMessage(concat([one, Uint8Array.of(0xff)]))).to.throw(ZenoCodecError, /empty payload/);
                expect(() => decodeOutboxMessage(huge)).to.throw(ZenoCodecError, /empty payload/);
            });

            it("rejects a non-canonical asset id before reading the amount", () => {
                const asset = head().bytes32(b32(1)).u256(1n).bytes(new Uint8Array()).finish();
                expect(() => decodeOutboxMessage(asset)).to.throw(ZenoCodecError, /non-canonical AssetID/);
                const bare = head().bytes32(b32(1)).finish();
                expect(() => decodeOutboxMessage(bare)).to.throw(ZenoCodecError, /non-canonical AssetID/);
            });

            it("rejects every truncation and a trailing byte", () => {
                for (let n = 0; n < burn.length; n++) {
                    expect(() => decodeOutboxMessage(burn.subarray(0, n)), `${n} bytes`).to.throw(ZenoCodecError);
                }
                expect(() => decodeOutboxMessage(concat([burn, Uint8Array.of(0)]))).to.throw(ZenoCodecError);
            });

            it("decodes a zero amount", () => {
                const zero = head().bytes32(assetIdFromZts(ZNN_ZTS).getBytes()).u256(0n).bytes(new Uint8Array()).finish();
                const message = decodeOutboxMessage(zero);
                expect(message.kind).to.equal(OutboxKind.L1_BURN);
                if (message.kind === OutboxKind.L1_BURN) expect(message.amount).to.equal(0n);
            });
        });

        it("rejects a withdrawal with a non-canonical asset id", () => {
            const data = new ZenoWriter()
                .bytes32(b32(1)).u64(2n).u32(0).u8(1)
                .address(addr(7)).bytes32(b32(1)).u256(1n).bytes(new Uint8Array())
                .finish();
            expect(() => decodeOutboxMessage(data)).to.throw(ZenoCodecError);
        });
    });

    describe("ExecutionResult", () => {
        const build = (keys: number[], tweak?: (w: ZenoWriter) => void) => {
            const w = new ZenoWriter().u16(1).u64(3n).bytes32(b32(1)).bytes32(b32(2));
            w.list(keys, (x, k) => {
                x.bytes32(b32(k));
                if (k === 9) x.u32(0xffffffff);
                else x.bytes(Uint8Array.of(k));
            });
            w.list([], () => undefined).list([], () => undefined).bytes(Uint8Array.of(7)).u256(0n);
            tweak?.(w);
            return w.finish();
        };

        it("decodes state diff entries including the EMPTY sentinel", () => {
            const result = decodeExecutionResult(build([1, 5, 9]));
            expect(result.stateDiff).to.have.length(3);
            expect(result.stateDiff[2].value).to.equal(null);
            expect(Array.from(result.stateDiff[0].value!)).to.deep.equal([1]);
            expect(Array.from(result.returnData)).to.deep.equal([7]);
        });

        it("rejects an unsorted or duplicated StateDiff", () => {
            expect(() => decodeExecutionResult(build([5, 1]))).to.throw(ZenoCodecError);
            expect(() => decodeExecutionResult(build([5, 5]))).to.throw(ZenoCodecError);
        });

        it("rejects trailing bytes", () => {
            expect(() => decodeExecutionResult(build([1], (w) => w.u8(0)))).to.throw(ZenoCodecError);
        });

        it("rejects ReturnData above MaxReturnData", () => {
            const data = new ZenoWriter().u16(1).u64(0n).bytes32(b32(0)).bytes32(b32(0))
                .list([], () => undefined).list([], () => undefined).list([], () => undefined)
                .bytes(new Uint8Array(1048577)).u256(0n).finish();
            expect(() => decodeExecutionResult(data)).to.throw(ZenoCodecError);
        });

        it("decodes an execution result under the widest runtimeConfig", () => {
            const event = (w: ZenoWriter, i: number) =>
                w.bytes32(b32(5)).u64(3n).u32(i).u32(0).bytes(new Uint8Array());
            const message = (w: ZenoWriter, i: number) =>
                w.bytes32(b32(5)).u64(3n).u32(i).u8(0).bytes32(b32(9)).bytes(new Uint8Array());
            const result = (events: number, outbox: number, returnData = 0) => {
                const w = new ZenoWriter().u16(1).u64(3n).bytes32(b32(1)).bytes32(b32(2)).u32(0);
                w.u32(events);
                for (let i = 0; i < events; i++) event(w, i);
                w.u32(outbox);
                for (let i = 0; i < outbox; i++) message(w, i);
                return w.bytes(new Uint8Array(returnData)).u256(0n).finish();
            };
            const decoded = decodeExecutionResult(result(65, 34));
            expect(decoded.events).to.have.length(65);
            expect(decoded.outbox).to.have.length(34);
            expect(decodeExecutionResult(result(0, 256)).outbox).to.have.length(256);
            expect(() => decodeExecutionResult(result(0, 257))).to.throw(ZenoCodecError, /exceeds|limit|more than/);
            expect(decodeExecutionResult(result(0, 0, 1000000)).returnData).to.have.length(1000000);
            expect(() => decodeExecutionResult(result(0, 0, 1048577))).to.throw(ZenoCodecError);
        });

        const withVersion = (version: number, events: (w: ZenoWriter) => void, outbox: (w: ZenoWriter) => void) => {
            const w = new ZenoWriter().u16(version).u64(3n).bytes32(b32(1)).bytes32(b32(2)).u32(0);
            events(w);
            outbox(w);
            return w.bytes(new Uint8Array()).u256(0n).finish();
        };
        const none = (w: ZenoWriter) => w.u32(0);
        const event = (w: ZenoWriter, eventIndex: number, inputIndex: bigint) =>
            w.bytes32(b32(5)).u64(inputIndex).u32(eventIndex).u32(0).bytes(new Uint8Array());
        const message = (w: ZenoWriter, outboxIndex: number, inputIndex: bigint) =>
            w.bytes32(b32(5)).u64(inputIndex).u32(outboxIndex).u8(0).bytes32(b32(9)).bytes(new Uint8Array());

        it("rejects an unknown version", () => {
            expect(() => decodeExecutionResult(withVersion(2, none, none))).to.throw(ZenoCodecError, /version 2/);
        });

        it("rejects an event whose eventIndex is not its position", () => {
            const events = (w: ZenoWriter) => { w.u32(2); event(w, 0, 3n); event(w, 2, 3n); };
            expect(() => decodeExecutionResult(withVersion(1, events, none))).to.throw(ZenoCodecError, /eventIndex/);
        });

        it("rejects an event with another inputIndex than the globalInputIndex", () => {
            const events = (w: ZenoWriter) => { w.u32(1); event(w, 0, 4n); };
            expect(() => decodeExecutionResult(withVersion(1, events, none))).to.throw(ZenoCodecError, /inputIndex/);
        });

        it("rejects an outbox message whose outboxIndex is not its position", () => {
            const outbox = (w: ZenoWriter) => { w.u32(1); message(w, 1, 3n); };
            expect(() => decodeExecutionResult(withVersion(1, none, outbox))).to.throw(ZenoCodecError, /outboxIndex/);
        });

        it("rejects an outbox message with another inputIndex than the globalInputIndex", () => {
            const outbox = (w: ZenoWriter) => { w.u32(1); message(w, 0, 4n); };
            expect(() => decodeExecutionResult(withVersion(1, none, outbox))).to.throw(ZenoCodecError, /inputIndex/);
        });

        it("decodes numbered events and outbox messages that carry the globalInputIndex", () => {
            const events = (w: ZenoWriter) => { w.u32(2); event(w, 0, 3n); event(w, 1, 3n); };
            const outbox = (w: ZenoWriter) => { w.u32(1); message(w, 0, 3n); };
            const result = decodeExecutionResult(withVersion(1, events, outbox));
            expect(result.events).to.have.length(2);
            expect(result.outbox).to.have.length(1);
        });
    });

    describe("DA bundle", () => {
        const record = (w: ZenoWriter, index: bigint, witnessKeys: number[] = []) => {
            w.u64(index).bytes(Uint8Array.of(0, 1, 2));
            w.list(witnessKeys, (x, k) => x.bytes32(b32(k)).u8(1).bytes(Uint8Array.of(k)).bytes(Uint8Array.of(9)));
            w.bytes(Uint8Array.of(7));
        };

        it("decodes ascending records and witnesses", () => {
            const w = new ZenoWriter();
            record(w, 1n, [1, 2]);
            record(w, 2n);
            const records = decodeBundle(w.finish());
            expect(records.map((r) => r.globalInputIndex)).to.deep.equal([1n, 2n]);
            expect(records[0].witnesses).to.have.length(2);
        });

        it("rejects records that do not ascend by globalInputIndex", () => {
            const descending = new ZenoWriter();
            record(descending, 2n);
            record(descending, 1n);
            expect(() => decodeBundle(descending.finish())).to.throw(ZenoCodecError, /globalInputIndex/);
            const repeated = new ZenoWriter();
            record(repeated, 1n);
            record(repeated, 1n);
            expect(() => decodeBundle(repeated.finish())).to.throw(ZenoCodecError, /globalInputIndex/);
        });

        it("refuses a bundle record with empty input data or a reserved kind", () => {
            const withInput = (input: Uint8Array) =>
                new ZenoWriter().u64(1n).bytes(input).list([], () => undefined).bytes(Uint8Array.of(7)).finish();
            expect(() => decodeBundle(withInput(new Uint8Array()))).to.throw(ZenoCodecError, /input data is empty/);
            for (const kind of [2, 6]) {
                expect(() => decodeBundle(withInput(Uint8Array.of(kind, 1))), String(kind))
                    .to.throw(ZenoCodecError, /input kind/);
            }
            expect(decodeBundle(withInput(Uint8Array.of(1, 1)))).to.have.length(1);
        });

        it("rejects witnesses whose keys descend", () => {
            const w = new ZenoWriter();
            record(w, 1n, [2, 1]);
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /witness keys/);
        });

        it("rejects witnesses whose keys repeat", () => {
            const w = new ZenoWriter();
            record(w, 1n, [3, 3]);
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /witness keys/);
        });

        // chunks_hash as the SHA3-256 of the SHA3-256 of each
        // 15 360-byte piece, written here from the definition.
        const chunksHashOf = (payload: Uint8Array) => {
            const pieces: Uint8Array[] = [];
            for (let i = 0; i < payload.length; i += 15360) {
                pieces.push(sha3_256(payload.subarray(i, i + 15360)));
            }
            return new Hash(Buffer.from(sha3_256(concat(pieces))));
        };
        const kind8Input = (totalSize: bigint, payload: Uint8Array, payloadHash = new Hash(Buffer.alloc(32, 0x26))) =>
            encodeInput(new Hash(Buffer.alloc(32, 0x24)), {
                kind: InputKind.CHUNKED_INPUT_FINALIZE,
                targetContract: new Hash(Buffer.alloc(32, 0x25)),
                plasmaLimit: 100n,
                payloadHash,
                totalSize,
                chunksHash: chunksHashOf(payload),
            });
        const kind8 = (w: ZenoWriter, index: bigint, totalSize: bigint, payload: Uint8Array, input = kind8Input(totalSize, payload)) => {
            w.u64(index).bytes(input).list([], () => undefined).bytes(Uint8Array.of(7)).bytes(payload);
        };

        it("decodes each witness form", () => {
            const hash = new Hash(Buffer.alloc(32, 0x31));
            const w = new ZenoWriter();
            w.u64(1n).bytes(Uint8Array.of(0, 1, 2));
            w.u32(3);
            w.bytes32(b32(1)).u8(0).bytes(Uint8Array.of(0xa1));
            w.bytes32(b32(2)).u8(1).bytes(Uint8Array.of(5, 6)).bytes(Uint8Array.of(0xa2));
            w.bytes32(b32(3)).u8(2).u32(9).bytes32(hash.getBytes()).bytes(Uint8Array.of(0xa3));
            w.bytes(Uint8Array.of(7));
            const [got] = decodeBundle(w.finish());
            expect(got.witnesses.map((e) => e.form)).to.deep.equal([0, 1, 2]);
            expect(got.witnesses[0]).to.deep.include({ proof: Uint8Array.of(0xa1) });
            expect(got.witnesses[1]).to.deep.include({ value: Uint8Array.of(5, 6), proof: Uint8Array.of(0xa2) });
            expect(got.witnesses[2]).to.deep.include({ valueLen: 9, proof: Uint8Array.of(0xa3) });
            expect((got.witnesses[2] as { valueHash: Hash }).valueHash.toString()).to.equal(hash.toString());
        });

        it("keeps a present-empty value distinct from an absent one", () => {
            const w = new ZenoWriter();
            w.u64(1n).bytes(Uint8Array.of(0, 1, 2));
            w.u32(2);
            w.bytes32(b32(1)).u8(1).bytes(new Uint8Array()).bytes(Uint8Array.of(9));
            w.bytes32(b32(2)).u8(2).u32(0).bytes32(b32(4)).bytes(Uint8Array.of(9));
            w.bytes(Uint8Array.of(7));
            const [got] = decodeBundle(w.finish());
            expect(got.witnesses.map((e) => e.form)).to.deep.equal([1, 2]);
        });

        it("rejects a witness form other than 0, 1 or 2", () => {
            const w = new ZenoWriter();
            w.u64(1n).bytes(Uint8Array.of(0, 1, 2)).u32(1).bytes32(b32(1)).u8(3).bytes(Uint8Array.of(9)).bytes(Uint8Array.of(7));
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /witness form 3 is not 0, 1 or 2/);
        });

        it("refuses a form 1 value or form 2 length above 1 MiB before reading it", () => {
            const head = () => new ZenoWriter().u64(1n).bytes(Uint8Array.of(0, 1, 2)).u32(1).bytes32(b32(1));
            expect(() => decodeBundle(head().u8(1).u32(1048577).finish())).to.throw(ZenoCodecError, /exceeds 1048576/);
            expect(() => decodeBundle(head().u8(2).u32(1048577).finish())).to.throw(ZenoCodecError, /exceeds 1048576/);
            const value = new Uint8Array(1048576);
            const form1 = head().u8(1).bytes(value).bytes(Uint8Array.of(9)).bytes(Uint8Array.of(7)).finish();
            expect(decodeBundle(form1)[0].witnesses).to.have.length(1);
            const form2 = head().u8(2).u32(1048576).bytes32(b32(2)).bytes(Uint8Array.of(9)).bytes(Uint8Array.of(7)).finish();
            expect(decodeBundle(form2)[0].witnesses).to.have.length(1);
        });

        it("refuses a proof longer than 8 293 bytes before reading it", () => {
            const head = () => new ZenoWriter().u64(1n).bytes(Uint8Array.of(0, 1, 2)).u32(1).bytes32(b32(1)).u8(0);
            expect(() => decodeBundle(head().u32(8294).finish())).to.throw(ZenoCodecError, /exceeds 8293/);
            const ok = head().bytes(new Uint8Array(8293)).bytes(Uint8Array.of(7)).finish();
            expect(decodeBundle(ok)[0].witnesses[0].proof).to.have.length(8293);
        });

        it("refuses a form 1 or form 2 proof longer than 8 293 bytes before reading it", () => {
            const head = () => new ZenoWriter().u64(1n).bytes(Uint8Array.of(0, 1, 2)).u32(1).bytes32(b32(1));
            const form1 = () => head().u8(1).bytes(Uint8Array.of(5));
            const form2 = () => head().u8(2).u32(9).bytes32(b32(2));
            expect(() => decodeBundle(form1().u32(8294).finish())).to.throw(ZenoCodecError, /exceeds 8293/);
            expect(() => decodeBundle(form2().u32(8294).finish())).to.throw(ZenoCodecError, /exceeds 8293/);
            const ok1 = form1().bytes(new Uint8Array(8293)).bytes(Uint8Array.of(7)).finish();
            expect(decodeBundle(ok1)[0].witnesses[0].proof).to.have.length(8293);
            const ok2 = form2().bytes(new Uint8Array(8293)).bytes(Uint8Array.of(7)).finish();
            expect(decodeBundle(ok2)[0].witnesses[0].proof).to.have.length(8293);
        });

        it("decodes form 1 values that total more than 1 MiB in one record", () => {
            const value = new Uint8Array(1048576);
            const w = new ZenoWriter();
            w.u64(1n).bytes(Uint8Array.of(0, 1, 2)).u32(2);
            w.bytes32(b32(1)).u8(1).bytes(value).bytes(Uint8Array.of(9));
            w.bytes32(b32(2)).u8(1).bytes(value).bytes(Uint8Array.of(9));
            w.bytes(Uint8Array.of(7));
            expect(decodeBundle(w.finish())[0].witnesses).to.have.length(2);
        });

        it("treats receipt status 4 as VALIDATION_FAILED and status 0 as a checked status", () => {
            const payload = new Uint8Array(100).fill(5);
            const w = new ZenoWriter();
            kind8(w, 1n, 100n, payload);
            const mismatch = w.finish();
            expect(decodeBundle(mismatch, new Map([[1n, 4]]))[0].chunkData).to.deep.equal(payload);
            expect(() => decodeBundle(mismatch, new Map([[1n, 0]]))).to.throw(ZenoCodecError, /payload_hash/);
        });

        it("refuses chunk data longer than 1 MiB before reading it", () => {
            const w = new ZenoWriter();
            w.u64(1n).bytes(kind8Input(1048577n, new Uint8Array())).u32(0).bytes(Uint8Array.of(7)).u32(1048577);
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /exceeds 1048576/);
        });

        it("rejects chunk data that does not match chunks_hash", () => {
            const payload = new Uint8Array(4096).fill(5);
            const flipped = Uint8Array.from(payload);
            flipped[100] ^= 1;
            const w = new ZenoWriter();
            kind8(w, 1n, 4096n, flipped, kind8Input(4096n, payload));
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /does not match its chunks_hash/);
        });

        it("checks payload_hash only for a record given a status other than VALIDATION_FAILED", () => {
            const payload = new Uint8Array(100).fill(5);
            const encode = (payloadHash?: Hash) => {
                const w = new ZenoWriter();
                kind8(w, 1n, 100n, payload, kind8Input(100n, payload, payloadHash));
                return w.finish();
            };
            const mismatch = encode();
            expect(decodeBundle(mismatch)[0].chunkData).to.deep.equal(payload);
            const failed = new Map([[1n, ReceiptStatus.VALIDATION_FAILED]]);
            expect(decodeBundle(mismatch, failed)[0].chunkData).to.deep.equal(payload);
            const success = new Map([[1n, ReceiptStatus.SUCCESS]]);
            expect(() => decodeBundle(mismatch, success)).to.throw(ZenoCodecError, /payload_hash/);
            const match = encode(new Hash(Buffer.from(sha3_256(payload))));
            expect(decodeBundle(match, success)[0].chunkData).to.deep.equal(payload);
            expect(decodeBundle(mismatch, new Map([[2n, ReceiptStatus.SUCCESS]]))[0].chunkData).to.deep.equal(payload);
        });

        it("decodes chunk data of two pieces", () => {
            const payload = new Uint8Array(15361).fill(6);
            const w = new ZenoWriter();
            kind8(w, 1n, 15361n, payload);
            expect(decodeBundle(w.finish())[0].chunkData).to.deep.equal(payload);
        });

        it("decodes chunk data of exactly one piece", () => {
            const payload = new Uint8Array(15360).fill(6);
            const w = new ZenoWriter();
            kind8(w, 1n, 15360n, payload);
            expect(decodeBundle(w.finish())[0].chunkData).to.deep.equal(payload);
        });

        it("refuses a 65th record before reading it", () => {
            const w = new ZenoWriter();
            for (let i = 1; i <= 64; i++) record(w, BigInt(i));
            expect(decodeBundle(w.finish())).to.have.length(64);
            const over = new ZenoWriter();
            for (let i = 1; i <= 64; i++) record(over, BigInt(i));
            over.raw(Uint8Array.of(1));
            expect(() => decodeBundle(over.finish())).to.throw(ZenoCodecError, /more than 64 records/);
        });

        it("refuses an execution result longer than 1 MiB before reading it", () => {
            const w = new ZenoWriter();
            w.u64(1n).bytes(Uint8Array.of(0, 1, 2)).u32(0).u32(1048577);
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /exceeds 1048576/);
        });

        it("decodes a kind-8 record whose chunk data is exactly total_size bytes", () => {
            const payload = new Uint8Array(4096).fill(5);
            const w = new ZenoWriter();
            kind8(w, 1n, 4096n, payload);
            expect(decodeBundle(w.finish())[0].chunkData).to.deep.equal(payload);
        });

        it("rejects a kind-8 record whose chunk data is not total_size bytes", () => {
            for (const length of [4095, 4097]) {
                const w = new ZenoWriter();
                kind8(w, 1n, 4096n, new Uint8Array(length));
                expect(() => decodeBundle(w.finish()), `${length}`).to.throw(ZenoCodecError, /total_size|exceeds 4096/);
            }
        });

        it("decodes a kind-8 record with total_size 0 and empty chunk data", () => {
            const w = new ZenoWriter();
            kind8(w, 1n, 0n, new Uint8Array());
            const [got] = decodeBundle(w.finish());
            expect(got.chunkData).to.deep.equal(new Uint8Array());
        });

        it("takes SHA3-256 of nothing as the chunks_hash of an empty payload", () => {
            // The executor's PayloadChunksHash hashes zero pieces for
            // an empty payload: this is SHA3-256 of the empty input.
            const empty = "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a";
            expect(chunksHashOf(new Uint8Array()).toString()).to.equal(empty);
            const input = encodeInput(new Hash(Buffer.alloc(32, 0x24)), {
                kind: InputKind.CHUNKED_INPUT_FINALIZE,
                targetContract: new Hash(Buffer.alloc(32, 0x25)),
                plasmaLimit: 100n,
                payloadHash: new Hash(Buffer.alloc(32, 0x26)),
                totalSize: 0n,
                chunksHash: Hash.parse(empty),
            });
            const w = new ZenoWriter();
            kind8(w, 1n, 0n, new Uint8Array(), input);
            expect(decodeBundle(w.finish())[0].chunkData).to.deep.equal(new Uint8Array());
            const twice = new ZenoWriter();
            kind8(twice, 1n, 0n, new Uint8Array(), kind8Input(0n, new Uint8Array(1)));
            expect(() => decodeBundle(twice.finish())).to.throw(ZenoCodecError, /chunks_hash/);
        });

        it("rejects a kind-8 record whose input data is not 145 bytes", () => {
            const full = kind8Input(4096n, new Uint8Array(4096));
            for (const input of [full.subarray(0, 144), concat([full, Uint8Array.of(0)])]) {
                const w = new ZenoWriter();
                kind8(w, 1n, 4096n, new Uint8Array(4096), input);
                expect(() => decodeBundle(w.finish()), `${input.length}`).to.throw(ZenoCodecError, /145/);
            }
        });

        it("rejects a kind-8 chunk length prefix above 1 MiB", () => {
            const w = new ZenoWriter();
            w.u64(1n).bytes(kind8Input(0xffffffffn, new Uint8Array())).list([], () => undefined).bytes(Uint8Array.of(7))
                .u32(0xffffffff).raw(Uint8Array.of(1, 2, 3, 4));
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /exceeds 1048576/);
        });

        it("leaves chunkData null for a kind-0 record", () => {
            const w = new ZenoWriter();
            record(w, 1n);
            expect(decodeBundle(w.finish())[0].chunkData).to.equal(null);
        });

        it("leaves chunkData null for records of kinds 1 and 7", () => {
            const w = new ZenoWriter();
            [1, 7].forEach((kind, i) => {
                w.u64(BigInt(i + 1)).bytes(Uint8Array.of(kind, 1, 2)).list([], () => undefined).bytes(Uint8Array.of(7));
            });
            const records = decodeBundle(w.finish());
            expect(records).to.have.length(2);
            expect(records.map((r) => r.chunkData)).to.deep.equal([null, null]);
        });

        it("rejects a kind-8 record whose total_size is 2^64 - 1 and chunk data is shorter", () => {
            const w = new ZenoWriter();
            kind8(w, 1n, (1n << 64n) - 1n, new Uint8Array(8));
            expect(() => decodeBundle(w.finish())).to.throw(ZenoCodecError, /total_size/);
        });
    });

    it("decodes deploy and upgrade ReturnData", () => {
        const deploy = decodeDeployReturnData(new ZenoWriter().bytes32(b32(1)).bytes32(b32(2)).finish());
        expect(deploy.codeHash.toString()).to.equal("01".repeat(32));
        expect(deploy.executableCodeHash.toString()).to.equal("02".repeat(32));

        const upgrade = decodeUpgradeReturnData(new ZenoWriter().bytes32(b32(3)).bytes32(b32(4)).finish());
        expect(upgrade.oldCodeHash.toString()).to.equal("03".repeat(32));
        expect(upgrade.newCodeHash).to.be.instanceOf(Hash);

        expect(() => decodeDeployReturnData(new Uint8Array(63))).to.throw(ZenoCodecError);
        expect(() => decodeUpgradeReturnData(new Uint8Array(65))).to.throw(ZenoCodecError);
    });

    it("returns revert data with its abort code", () => {
        const revert = decodeRevertData(12, Uint8Array.of(1, 2, 3));
        expect(revert.abortCode).to.equal(12);
        expect(Array.from(revert.data)).to.deep.equal([1, 2, 3]);
        expect(() => decodeRevertData(1, new Uint8Array(1048577))).to.throw(ZenoCodecError);
    });

    it("returns copies from a Buffer", () => {
        const source = Buffer.from(new ZenoWriter().bytes(Uint8Array.of(1, 2, 3)).finish());
        const field = new ZenoReader(source).bytes();
        source.fill(0xff);
        expect(Array.from(field)).to.deep.equal([1, 2, 3]);
    });

    describe("an event under the widest runtimeConfig", () => {
        const event = (topics: number, dataLength: number) =>
            new ZenoWriter().bytes32(b32(1)).u64(3n).u32(0)
                .list(Array.from({ length: topics }, () => b32(2)), (w, t) => w.bytes32(t))
                .bytes(new Uint8Array(dataLength)).finish();

        it("decodes 255 topics and 1 048 576 data bytes", () => {
            const decoded = decodeEvent(event(255, 1048576));
            expect(decoded.topics).to.have.length(255);
            expect(decoded.data).to.have.length(1048576);
        });

        it("refuses 256 topics and 1 048 577 data bytes", () => {
            expect(() => decodeEvent(event(256, 0))).to.throw(ZenoCodecError);
            expect(() => decodeEvent(event(1, 1048577))).to.throw(ZenoCodecError);
        });
    });

    describe("decodeEvent", () => {
        const suite: { vectors: { id: string; encoded_hex: string }[] } = JSON.parse(
            readFileSync(new URL("./fixtures/serialization-conformance-v1.json", import.meta.url), "utf8")
        );
        const vector = suite.vectors.find((v) => v.id === "CV-RESULT-1");
        if (!vector) throw new Error("missing vector CV-RESULT-1");
        const first = decodeExecutionResult(Uint8Array.from(Buffer.from(vector.encoded_hex, "hex"))).events[0];
        const bytes = new ZenoWriter().bytes32(first.contractId.getBytes()).u64(first.inputIndex).u32(first.eventIndex)
            .list(first.topics, (w, t) => w.bytes32(t.getBytes())).bytes(first.data).finish();

        it("decodes the event bytes the vector holds", () => {
            expect(vector.encoded_hex).to.contain(Buffer.from(bytes).toString("hex"));
            expect(decodeEvent(bytes)).to.deep.equal(first);
        });

        it("rejects a trailing byte", () => {
            expect(() => decodeEvent(concat([bytes, Uint8Array.of(0)]))).to.throw(ZenoCodecError);
        });
    });
});
