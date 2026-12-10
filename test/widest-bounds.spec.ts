import { expect } from "chai";
import {
    InputKind,
    ZenoCodecError,
    ZenoWriter,
    decodeBundle,
    decodeExecutionResult,
    decodeOutboxMessage,
    decodeRevertData,
} from "../src/index.js";

const b32 = (n: number) => new Uint8Array(32).fill(n);

// The encoded size of an ExecutionResult with every list empty.
const EMPTY_RESULT_BYTES = 122;
const MIB = 1024 * 1024;

const result = (body: (w: ZenoWriter) => void) => {
    const w = new ZenoWriter().u16(1).u64(3n).bytes32(b32(1)).bytes32(b32(2));
    body(w);
    return w.finish();
};
const withReturnData = (length: number) =>
    result((w) => w.u32(0).u32(0).u32(0).bytes(new Uint8Array(length)).u256(0n));
const withEventData = (lengths: number[]) =>
    result((w) => {
        w.u32(0).u32(lengths.length);
        lengths.forEach((length, i) => {
            w.bytes32(b32(5)).u64(3n).u32(i).u32(0).bytes(new Uint8Array(length));
        });
        w.u32(0).bytes(new Uint8Array()).u256(0n);
    });

describe("codec bounds at the widest runtimeConfig", () => {
    it("defines the live input kinds 0, 1, 7 and 8", () => {
        expect(Object.values(InputKind).sort((a, b) => a - b)).to.deep.equal([0, 1, 7, 8]);
    });

    describe("an execution result", () => {
        it("decodes return data that fills the 1 MiB result and refuses one byte more", () => {
            const fits = MIB - EMPTY_RESULT_BYTES;
            expect(withReturnData(0)).to.have.length(EMPTY_RESULT_BYTES);
            expect(decodeExecutionResult(withReturnData(fits)).returnData).to.have.length(fits);
            expect(() => decodeExecutionResult(withReturnData(fits + 1))).to.throw(ZenoCodecError, /ExecutionResult exceeds 1048576/);
        });

        it("refuses events whose data together exceed 1 MiB", () => {
            expect(() => decodeExecutionResult(withEventData([600_000, 600_000])))
                .to.throw(ZenoCodecError, /ExecutionResult exceeds 1048576/);
            expect(decodeExecutionResult(withEventData([400_000, 400_000])).events).to.have.length(2);
        });

        it("decodes a 20 000 byte state value", () => {
            const data = result((w) => {
                w.u32(1).bytes32(b32(7)).u32(20_000).raw(new Uint8Array(20_000));
                w.u32(0).u32(0).bytes(new Uint8Array()).u256(0n);
            });
            expect(decodeExecutionResult(data).stateDiff[0].value).to.have.length(20_000);
        });
    });

    it("refuses a bundle record of every kind outside 0, 1, 7 and 8", () => {
        const withKind = (kind: number) =>
            new ZenoWriter().u64(1n).bytes(Uint8Array.of(kind, 1)).list([], () => undefined).bytes(Uint8Array.of(7)).finish();
        for (const kind of [3, 4, 5, 9, 255]) {
            expect(() => decodeBundle(withKind(kind)), String(kind)).to.throw(ZenoCodecError, /input kind/);
        }
        for (const kind of [0, 1, 7]) {
            expect(decodeBundle(withKind(kind)), String(kind)).to.have.length(1);
        }
    });

    it("decodes revert data of exactly 1 MiB", () => {
        expect(decodeRevertData(1, new Uint8Array(MIB)).data).to.have.length(MIB);
    });

    it("keeps the outbox payload bound at 8 KiB", () => {
        const message = (length: number) =>
            new ZenoWriter().bytes32(b32(1)).u64(2n).u32(0).u8(0).bytes32(b32(9)).bytes(new Uint8Array(length)).finish();
        expect(decodeOutboxMessage(message(8192)).payload).to.have.length(8192);
        expect(() => decodeOutboxMessage(message(8193))).to.throw(ZenoCodecError);
    });
});
