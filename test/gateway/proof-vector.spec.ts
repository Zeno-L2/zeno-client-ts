import { expect } from "chai";
import { sha3_256 } from "@noble/hashes/sha3";
import { Hash } from "znn-typescript-sdk";
import { GatewayClient, GatewayVerificationError } from "../../src/index.js";
import { body, standIn } from "./settlement.js";
import type { ProofAnswer } from "../../src/index.js";
import { startReplay } from "./replay.js";
import type { RecordedCall } from "./replay.js";

// A two-leaf smt-v2 tree written from the format's hash and proof
// definitions. The hash helper below uses nothing from src or the
// SDK's state module; only the replay cases import the client.

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytesOf = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));
const cat = (...parts: Uint8Array[]) => Uint8Array.from(Buffer.concat(parts));
const u32 = (n: number) => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);

// leaf = SHA3-256(0x00 || path || value_len u32 || SHA3-256(value))
const leaf = (path: Uint8Array, value: Uint8Array) =>
    sha3_256(cat(Uint8Array.of(0), path, u32(value.length), sha3_256(value)));
// node = SHA3-256(0x01 || level u8 || left || right)
const node = (level: number, left: Uint8Array, right: Uint8Array) =>
    sha3_256(cat(Uint8Array.of(1, level), left, right));

const A = "00".repeat(32);
const B = "80" + "00".repeat(31);
const C = "40" + "00".repeat(31);
const ONE = Uint8Array.of(1);
const NONE = new Uint8Array();
const LEVEL_0 = "80" + "00".repeat(31);

const leafA = leaf(bytesOf(A), ONE);
const leafB = leaf(bytesOf(B), NONE);
const rootOf = () => node(0, leafA, leafB);
const proofA = () => cat(Uint8Array.of(1), bytesOf(LEVEL_0), leafB);
const proofB = () => cat(Uint8Array.of(1), bytesOf(LEVEL_0), leafA);
const proofC = () => cat(
    Uint8Array.of(2), bytesOf(LEVEL_0), leafB, bytesOf(A), u32(1), sha3_256(ONE)
);

// The bytes as literals, so the file shows what the client replays.
const ROOT = "454e51b14c943fcc0e255fcb13810894c471975585a7f6d38302bd65358d834f";
const PROOF_A =
    "018000000000000000000000000000000000000000000000000000000000000000e910be21f11d0958da07e4a43523cb1ac16040067f71ebae6c8294313891b424";
const PROOF_B =
    "018000000000000000000000000000000000000000000000000000000000000000103f63d2837eb4e82df28dbb08b497923844ac66e61564b1608bd356ae30ff82";
const PROOF_C =
    "028000000000000000000000000000000000000000000000000000000000000000e910be21f11d0958da07e4a43523cb1ac16040067f71ebae6c8294313891b4240000000000000000000000000000000000000000000000000000000000000000000000012767f15c8af2f2c7225d5273fdd683edc714110a987d1054697c348aed4e6cc7";

const EMPTY_HASH = "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a";

describe("a hand-written smt-v2 vector", () => {
    it("follows the format", () => {
        expect(hex(sha3_256(NONE))).to.equal(EMPTY_HASH);
        expect(hex(rootOf())).to.equal(ROOT);
        expect(hex(proofA())).to.equal(PROOF_A);
        expect(hex(proofB())).to.equal(PROOF_B);
        expect(hex(proofC())).to.equal(PROOF_C);
        expect([PROOF_A, PROOF_B, PROOF_C].map((p) => p.length / 2)).to.deep.equal([65, 65, 133]);
    });

    const domain = 1;
    const answer = (proofs: [string, string, string], postStateRoot = ROOT): RecordedCall => ({
        name: "hand-written getProof",
        method: "zeno_getProof",
        params: [domain, [A, B, C], "0"],
        response: {
            jsonrpc: "2.0",
            id: 1,
            result: {
                domainId: domain,
                batchId: "0",
                verified: true,
                postStateRoot,
                proofs: [
                    { path: A, present: true, value: "01", proof: proofs[0] },
                    { path: B, present: true, value: "", proof: proofs[1] },
                    { path: C, present: false, value: null, proof: proofs[2] },
                ],
            },
        },
    });
    const entryRoot = (root: string) => ({
        preStateRoot: Hash.parse("00".repeat(32)),
        postStateRoot: Hash.parse(root),
        receiptRoot: Hash.parse("00".repeat(32)),
        outboxRoot: Hash.parse("00".repeat(32)),
        daHash: Hash.parse("00".repeat(32)),
        finalizeAtHeight: 2n ** 64n - 1n,
    });
    const read = async (call: RecordedCall, settledRoot = ROOT) => {
        const replay = await startReplay([call]);
        const client = await GatewayClient.connect(replay.url, {
            settlement: standIn({ 0: entryRoot(settledRoot) }, { nextBatchId: 1n }),
        });
        try {
            return await client.getProof(domain, [A, B, C]);
        } finally {
            client.close();
            await replay.close();
        }
    };
    const failure = async (promise: Promise<unknown>) => {
        try {
            await promise;
        } catch (error) {
            expect(error).to.be.instanceOf(GatewayVerificationError);
            return (error as GatewayVerificationError).check;
        }
        throw new Error("expected a GatewayVerificationError");
    };
    const flip = (text: string, byte: number) => {
        const bytes = Buffer.from(text, "hex");
        bytes[byte] ^= 1;
        return bytes.toString("hex");
    };

    it("verifies a hand-written getProof answer against a known root", async () => {
        const got = await read(answer([PROOF_A, PROOF_B, PROOF_C]));
        expect(got.check).to.deep.equal({ proofs: 3, rootChecked: true, pathsChecked: true });
        expect(body<ProofAnswer>(got).proofs.map((p) => [p.present, p.value])).to.deep.equal([[true, "01"], [true, ""], [false, null]]);
    });

    it("fails on any one changed byte", async () => {
        // A's sibling starts after kind and the 32-byte level bitmap.
        const siblingA = flip(PROOF_A, 33);
        expect(await failure(read(answer([siblingA, PROOF_B, PROOF_C])))).to.equal("inclusion proof");
        const lastC = flip(PROOF_C, PROOF_C.length / 2 - 1);
        expect(await failure(read(answer([PROOF_A, PROOF_B, lastC])))).to.equal("absence proof");
        const changed = answer([PROOF_A, PROOF_B, PROOF_C]);
        (changed.response.result as { proofs: { value: string }[] }).proofs[0].value = "02";
        expect(await failure(read(changed))).to.equal("inclusion proof");
        expect(await failure(read(answer([PROOF_A, PROOF_B, PROOF_C]), flip(ROOT, 0)))).to.equal("batch root");
    });
});
