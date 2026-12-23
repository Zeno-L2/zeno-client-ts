import { expect } from "chai";
import { sha3_256 } from "@noble/hashes/sha3";
import {
    AccountBlock,
    Address,
    BlockTypeEnum,
    Hash,
    LedgerApi,
    MomentumHeader,
    SETTLEMENT_ADDRESS,
    TokenStandard,
    ZNN_ZTS,
    settlement,
    state,
} from "znn-typescript-sdk";
import type { Client } from "znn-typescript-sdk";
import { nodeSendSource, nodeSettlementSource } from "../../src/index.js";
import { settlementSourceOf } from "../../src/gateway/l1.js";
import type { SettlementSource } from "../../src/gateway/l1.js";
import { BatchRootCache } from "../../src/gateway/verify.js";
import type { SettlementBatchEntry } from "../../src/gateway/verify.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const bytes = (...parts: Uint8Array[]) => Uint8Array.from(Buffer.concat(parts));
const u64 = (n: number) => {
    const out = Buffer.alloc(8);
    out.writeBigUInt64BE(BigInt(n));
    return out;
};
const h = (n: number) => new Hash(Buffer.alloc(32, n));
const CALLER = Address.parse("z16yqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqvrvjf7");

/**
 * go-zenon AccountBlock.ComputeHash for a block with no descendants,
 * written from the definition.
 */
function blockHash(b: Json): Hash {
    const amount = BigInt(b.amount);
    const amountBytes = Buffer.alloc(32);
    amountBytes.writeBigUInt64BE(amount, 24);
    const nonce = Buffer.from(b.nonce, "hex");
    return new Hash(Buffer.from(sha3_256(bytes(
        u64(b.version), u64(b.chainIdentifier), u64(b.blockType),
        Hash.parse(b.previousHash).getBytes(), u64(b.height),
        Hash.parse(b.momentumAcknowledged.hash).getBytes(), u64(b.momentumAcknowledged.height),
        Address.parse(b.address).getBytes(), Address.parse(b.toAddress).getBytes(),
        amountBytes, TokenStandard.parse(b.tokenStandard).getBytes(), Hash.parse(b.fromBlockHash).getBytes(),
        sha3_256(new Uint8Array()), sha3_256(Buffer.from(b.data, "base64")),
        u64(b.fusedPlasma), u64(b.difficulty), Buffer.concat([Buffer.alloc(8 - nonce.length), nonce])
    ))));
}

/**
 * A UserSend to Settlement at height 5, confirmed by the momentum at
 * height 10.
 */
function sendJson(data = "YWJj"): Json {
    const block: Json = {
        version: 1, chainIdentifier: 1, blockType: BlockTypeEnum.UserSend,
        previousHash: h(0x01).toString(), height: 5,
        momentumAcknowledged: { hash: h(0x02).toString(), height: 9 },
        address: CALLER.toString(), toAddress: SETTLEMENT_ADDRESS.toString(), amount: "0",
        tokenStandard: ZNN_ZTS.toString(), fromBlockHash: h(0).toString(), data,
        fusedPlasma: 0, difficulty: 0, nonce: "0000000000000000", publicKey: "", signature: "",
        descendantBlocks: [],
    };
    block.hash = blockHash(block).toString();
    return block;
}

interface Chain {
    block: Json;
    header: MomentumHeader;
    momentum: Json;
}

/** A version-3 header at height 10 whose content lists `listed`. */
function chainOf(block: Json, listed: Json = block): Chain {
    const content = [{ address: listed.address, hash: listed.hash, height: listed.height }];
    const contentHash = new Hash(Buffer.from(sha3_256(bytes(
        Address.parse(listed.address).getBytes(), u64(listed.height), Hash.parse(listed.hash).getBytes()
    ))));
    const header = new MomentumHeader(
        3, 1, h(0), h(0x10), 10, 1_000, h(0x11), contentHash, h(0x12), 0, 0, h(0x13), h(0x14),
        Buffer.alloc(0), Buffer.alloc(0)
    );
    header.hash = header.computeHash();
    const momentum = {
        version: 3, chainIdentifier: 1, hash: header.hash.toString(), previousHash: h(0x10).toString(), height: 10,
        timestamp: 1_000, data: "", content, changesHash: h(0x12).toString(), publicKey: "", signature: "",
        producer: CALLER.toString(), stateRoot: h(0x13).toString(),
    };
    return { block: { ...block, confirmationDetail: { numConfirmations: 1, momentumHeight: 10, momentumHash: header.hash.toString(), momentumTimestamp: 1_000 } }, header, momentum };
}

/** A ledger whose node answers each method from `answers`. */
function ledgerOf(answers: Record<string, (params: unknown[]) => unknown>): { ledger: LedgerApi; calls: string[] } {
    const calls: string[] = [];
    const ledger = new LedgerApi();
    ledger.setClient({
        sendRequest: async (method: string, params: unknown[] = []) => {
            calls.push(method);
            const answer = answers[method];
            if (!answer) throw new Error(`unexpected request ${method}`);
            return answer(params);
        },
    } as unknown as Client);
    return { ledger, calls };
}

const headerList = (...headers: MomentumHeader[]) => ({ count: headers.length, list: headers.map((x) => x.toJson()) });

/**
 * Counts the AccountBlock.fromJson calls during `run` and restores the
 * parser after it.
 */
async function countingParse(run: (parsed: Json[]) => Promise<void>): Promise<void> {
    const original = AccountBlock.fromJson;
    const parsed: Json[] = [];
    AccountBlock.fromJson = (json) => {
        parsed.push(json);
        return original.call(AccountBlock, json);
    };
    try {
        await run(parsed);
    } finally {
        AccountBlock.fromJson = original;
    }
}

describe("settlementSourceOf", () => {
    const headers = { latest: async () => ({ header: { height: 9 } as MomentumHeader, verified: false }) };
    const storageOf = (variables: Record<string, Json | null>, seen: unknown[][] = []) => ({
        readBatch: async (...args: unknown[]) => {
            seen.push(["readBatch", ...args]);
            return null;
        },
        readVariable: async (height: number, key: Uint8Array, variable: string) => {
            seen.push(["readVariable", height, Buffer.from(key).toString("hex"), variable]);
            return variables[variable] ?? null;
        },
        isOutboxProcessed: async (height: number, id: Hash) => {
            seen.push(["isOutboxProcessed", height, id.toString()]);
            return true;
        },
    });

    it("reports the latest header's height", async () => {
        expect(await settlementSourceOf(headers, storageOf({})).height()).to.equal(9);
    });

    it("processedOutbox reads isOutboxProcessed at the height", async () => {
        const seen: unknown[][] = [];
        const id = new Hash(Buffer.alloc(32, 5));
        expect(await settlementSourceOf(headers, storageOf({}, seen)).processedOutbox(id, 9)).to.equal(true);
        expect(seen).to.deep.equal([["isOutboxProcessed", 9, id.toString()]]);
    });

    it("reads a batch at the height it is given", async () => {
        const entry = { finalizeAtHeight: 0n };
        const seen: unknown[][] = [];
        const storage = { ...storageOf({}, seen), readBatch: async (...args: unknown[]) => { seen.push(args); return entry; } };
        const source = settlementSourceOf(headers, storage as never);
        expect(await source.batch(1, 2n, 9)).to.equal(entry);
        expect(seen).to.deep.equal([[1, 2n, 9]]);
        const none = settlementSourceOf(headers, storageOf({}));
        expect(await none.batch(1, 2n, 9)).to.equal(null);
    });

    it("returns the storage read as it is, including whether its header was verified", async () => {
        for (const verified of [true, false]) {
            const entry = { finalizeAtHeight: 5n, verified };
            const storage = { ...storageOf({}), readBatch: async () => entry };
            const got = await settlementSourceOf(headers, storage as never).batch(1, 2n, 9);
            expect(got).to.equal(entry);
            expect((got as unknown as { verified: boolean }).verified).to.equal(verified);
        }
    });

    it("reads nextBatchId from the input sequence cursor", async () => {
        const seen: unknown[][] = [];
        const key = Buffer.from(settlement.SettlementKeys.inputSequenceCursor(1)).toString("hex");
        expect(await settlementSourceOf(headers, storageOf({}, seen)).nextBatchId(1, 9)).to.equal(0n);
        expect(seen).to.deep.equal([["readVariable", 9, key, "inputSequenceCursor"]]);
        expect(await settlementSourceOf(headers, storageOf({ inputSequenceCursor: { nextBatchId: 7n } })).nextBatchId(1, 9)).to.equal(7n);
        expect(await settlementSourceOf(headers, storageOf({ inputSequenceCursor: { nextBatchId: 2n ** 64n - 1n } })).nextBatchId(1, 9)).to.equal(2n ** 64n - 1n);
    });

    it("passes a batch id above 2^53 to the storage read unchanged", async () => {
        const seen: unknown[][] = [];
        const storage = { ...storageOf({}, seen), readBatch: async (...args: unknown[]) => { seen.push(args); return null; } };
        await settlementSourceOf(headers, storage as never).batch(1, 2n ** 64n - 1n, 9);
        expect(seen).to.deep.equal([[1, 2n ** 64n - 1n, 9]]);
    });

    it("reads runtimeKind from the domain record", async () => {
        const seen: unknown[][] = [];
        const key = Buffer.from(settlement.SettlementKeys.domainRecord(1)).toString("hex");
        expect(await settlementSourceOf(headers, storageOf({}, seen)).runtimeKind(1, 9)).to.equal(null);
        expect(seen).to.deep.equal([["readVariable", 9, key, "domainRecord"]]);
        expect(await settlementSourceOf(headers, storageOf({ domainRecord: { runtimeKind: 0 } })).runtimeKind(1, 9)).to.equal(0);
        expect(await settlementSourceOf(headers, storageOf({ domainRecord: { runtimeKind: 1 } })).runtimeKind(1, 9)).to.equal(1);
    });
});

describe("nodeSettlementSource", () => {
    const { header, momentum } = chainOf(sendJson());

    it("fails height() when the header does not hash to its hash", async () => {
        const forged = MomentumHeader.fromJson({ ...header.toJson(), timestamp: 1_001 });
        const { ledger } = ledgerOf({
            "ledger.getFrontierMomentum": () => momentum,
            "ledger.getMomentumHeaders": () => headerList(forged),
        });
        let thrown: unknown;
        try {
            await nodeSettlementSource(ledger).height();
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(state.MomentumHeaderError);
    });

    it("fails batch() when the proof root differs from the header's stateRoot", async () => {
        const { ledger } = ledgerOf({
            "ledger.getMomentumHeaders": () => headerList(header),
            "ledger.getProof": () => ({ value: null, proof: "", root: h(0x99).toString() }),
        });
        let thrown: unknown;
        try {
            await nodeSettlementSource(ledger).batch(1, 0n, 10);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(settlement.SettlementProofError);
        expect((thrown as Error).message).to.match(/proof root does not match/);
    });

    describe("the header all reads of an answer share", () => {
        /** The momentum at `height` with `root`, as the node names and serves it. */
        const momentumAt = (height: number, root: Hash) => {
            const bound = MomentumHeader.fromJson({ ...header.toJson(), height, stateRoot: root.toString() });
            bound.hash = bound.computeHash();
            return { header: bound, named: { ...momentum, height, hash: bound.hash.toString() } };
        };
        const short = { "ledger.getFrontierMomentum": "frontier", "ledger.getMomentumHeaders": "header", "ledger.getProof": "proof" } as const;

        /** A node at `at.momentum` whose proofs name the root of that momentum. */
        const serve = (at: { momentum: ReturnType<typeof momentumAt>; down?: boolean }) => {
            const { ledger, calls } = ledgerOf({
                "ledger.getFrontierMomentum": () => at.momentum.named,
                "ledger.getMomentumHeaders": () => {
                    if (at.down) throw new Error("socket closed");
                    return headerList(at.momentum.header);
                },
                "ledger.getProof": () => ({ value: null, proof: "", root: at.momentum.header.stateRoot.toString() }),
            });
            const source = nodeSettlementSource(ledger);
            /** What the reads for one answer ask the node, and why the empty proof fails. */
            const answer = async () => {
                calls.length = 0;
                const failures: string[] = [];
                const keep = (error: unknown) => void failures.push((error as Error).message);
                const height = await source.height();
                await source.nextBatchId(1, height).catch(keep);
                await source.batch(1, 0n, height).catch(keep);
                return { asked: calls.map((c) => short[c as keyof typeof short]), failures };
            };
            return { source, answer };
        };
        // The root check comes first, so this names a proof that passed it.
        const EMPTY = "proof is 0 bytes, shorter than the 33-byte header";
        const unproven = [EMPTY, EMPTY];

        it("is asked for once in a momentum, and again in the next", async () => {
            const at = { momentum: momentumAt(10, h(0x13)) };
            const { answer } = serve(at);
            expect(await answer()).to.deep.equal({ asked: ["frontier", "header", "proof", "proof"], failures: unproven });
            expect(await answer()).to.deep.equal({ asked: ["frontier", "proof", "proof"], failures: unproven });
            at.momentum = momentumAt(11, h(0x14));
            expect(await answer()).to.deep.equal({ asked: ["frontier", "header", "proof", "proof"], failures: unproven });
        });

        it("is asked for again when the node replaces the momentum at that height", async () => {
            const at = { momentum: momentumAt(10, h(0x13)) };
            const { answer } = serve(at);
            await answer();
            at.momentum = momentumAt(10, h(0x15));
            expect(await answer()).to.deep.equal({ asked: ["frontier", "header", "proof", "proof"], failures: unproven });
        });

        it("is that of the height a read names, and a failed request keeps none", async () => {
            const at: Parameters<typeof serve>[0] = { momentum: momentumAt(10, h(0x13)) };
            const { source, answer } = serve(at);
            await answer();
            let thrown: unknown;
            at.momentum = momentumAt(9, h(0x12));
            at.down = true;
            await source.batch(1, 0n, 9).catch((error: unknown) => (thrown = error));
            expect((thrown as Error).message).to.equal("socket closed");
            at.down = false;
            await source.batch(1, 0n, 9).catch((error: unknown) => (thrown = error));
            expect((thrown as Error).message).to.equal(EMPTY);
        });
    });
});

describe("nodeSendSource", () => {
    const base = sendJson();
    const hash = Hash.parse(base.hash);

    /**
     * A ledger serving `reply` for the send and `chain`'s header and
     * momentum.
     */
    const serve = (chain: Chain, reply: unknown = chain.block, momentum: Json | null = chain.momentum) => {
        const asked: number[] = [];
        const { ledger } = ledgerOf({
            "ledger.getAccountBlockByHash": () => reply,
            "ledger.getMomentumHeaders": (p) => { asked.push(p[0] as number); return headerList(chain.header); },
            "ledger.getMomentumByHash": () => momentum,
        });
        return { ledger, asked };
    };

    const failsWith = async (run: () => Promise<unknown>, type: new (...a: never[]) => Error, detail?: RegExp | string) => {
        let thrown: unknown;
        try {
            await run();
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(type);
        if (detail instanceof RegExp) expect((thrown as Error).message).to.match(detail);
        if (typeof detail === "string") expect((thrown as state.LightClientError).code).to.equal(detail);
    };

    describe("the raw reply", () => {
        const rejects = (edit: (r: Json) => void, type: new (...a: never[]) => Error) =>
            countingParse(async (parsed) => {
                const chain = chainOf(base);
                const reply = { ...chain.block };
                edit(reply);
                const { ledger } = serve(chain, reply);
                await failsWith(() => nodeSendSource(ledger)(hash), type);
                expect(parsed).to.have.length(0);
            });

        it("refuses a reply that is not a plain object", async () => {
            for (const bad of [5, [], "x"]) {
                await countingParse(async (parsed) => {
                    const { ledger } = serve(chainOf(base), bad);
                    await failsWith(() => nodeSendSource(ledger)(hash), TypeError, /the block is not an object/);
                    expect(parsed).to.have.length(0);
                });
            }
        });

        it("refuses a data or publicKey that is not a string", async () => {
            await rejects((r) => { r.data = { length: 1e9 }; }, TypeError);
            await rejects((r) => { r.publicKey = { length: 1e9 }; }, TypeError);
        });

        it("refuses a data string above 21 848 characters", () => rejects((r) => { r.data = "A".repeat(21_849); }, RangeError));
        it("refuses a signature above 128 characters", () => rejects((r) => { r.signature = "A".repeat(129); }, RangeError));
        it("refuses an amount above 79 characters", () => rejects((r) => { r.amount = "9".repeat(80); }, RangeError));
        it("refuses a block with descendant blocks", () =>
            rejects((r) => { r.descendantBlocks = [{ ...base }]; }, RangeError));

        // A field at its bound reaches the parser; the outcome after
        // that is the parser's and the hash check's.
        const reaches = (edit: (r: Json) => void) =>
            countingParse(async (parsed) => {
                const chain = chainOf(base);
                const reply = { ...chain.block };
                edit(reply);
                const { ledger } = serve(chain, reply);
                await nodeSendSource(ledger)(hash).catch(() => undefined);
                expect(parsed).to.have.length(1);
            });

        it("lets a field at its bound reach the parser", async () => {
            await reaches((r) => { r.data = "A".repeat(21_848); });
            await reaches((r) => { r.publicKey = "A".repeat(128); });
            await reaches((r) => { r.signature = "A".repeat(128); });
            await reaches((r) => { r.amount = "9".repeat(79); });
            await reaches((r) => { r.nonce = "0".repeat(16); });
        });

        it("refuses a publicKey above 128 characters", () => rejects((r) => { r.publicKey = "A".repeat(129); }, RangeError));
        it("refuses a nonce above 16 characters", () => rejects((r) => { r.nonce = "0".repeat(17); }, RangeError));

        it("refuses a hash or address string above 64 characters", async () => {
            for (const field of ["hash", "previousHash", "address", "toAddress", "tokenStandard", "fromBlockHash"]) {
                await rejects((r) => { r[field] = "a".repeat(65); }, RangeError);
            }
            await rejects((r) => { r.momentumAcknowledged = { ...r.momentumAcknowledged, hash: "a".repeat(65) }; }, RangeError);
            await rejects((r) => { r.confirmationDetail = { ...r.confirmationDetail, momentumHash: "a".repeat(65) }; }, RangeError);
        });

        it("refuses a hash, address, amount or nonce that is not a string", async () => {
            for (const field of ["hash", "previousHash", "address", "toAddress", "tokenStandard", "fromBlockHash", "amount", "nonce"]) {
                await rejects((r) => { r[field] = { length: 1e9 }; }, TypeError);
            }
            await rejects((r) => { r.signature = { length: 1e9 }; }, TypeError);
            await rejects((r) => { r.momentumAcknowledged = { ...r.momentumAcknowledged, hash: { length: 1e9 } }; }, TypeError);
            await rejects((r) => { r.confirmationDetail = { ...r.confirmationDetail, momentumHash: { length: 1e9 } }; }, TypeError);
        });

        it("refuses a number field that is not a non-negative safe integer", async () => {
            // Every case, whatever the block's hash, must fail on its
            // type before the parser runs.
            const top = ["version", "chainIdentifier", "blockType", "height", "fusedPlasma", "difficulty"];
            for (const field of top) {
                for (const bad of [[2], "2", -1, 1.5, 2 ** 53, null]) {
                    await rejects((r) => { r[field] = bad; }, TypeError);
                }
            }
            for (const bad of [[2], "2", -1, 1.5]) {
                await rejects((r) => { r.momentumAcknowledged = { ...r.momentumAcknowledged, height: bad }; }, TypeError);
                for (const field of ["numConfirmations", "momentumHeight", "momentumTimestamp"]) {
                    await rejects((r) => { r.confirmationDetail = { ...r.confirmationDetail, [field]: bad }; }, TypeError);
                }
            }
        });

        it("refuses a momentumAcknowledged or confirmationDetail that is not an object", async () => {
            await rejects((r) => { r.momentumAcknowledged = "x"; }, TypeError);
            await rejects((r) => { r.momentumAcknowledged = null; }, TypeError);
            await rejects((r) => { r.confirmationDetail = 5; }, TypeError);
            await rejects((r) => { r.confirmationDetail = []; }, TypeError);
        });

        it("refuses descendantBlocks that is not a list, however it is nested or long", async () => {
            await rejects((r) => { r.descendantBlocks = {}; }, TypeError);
            await rejects((r) => { r.descendantBlocks = { length: 0 }; }, TypeError);
            await rejects((r) => { r.descendantBlocks = "x"; }, TypeError);
            await rejects((r) => { r.descendantBlocks = new Array(1e9); }, RangeError);
            let nested: Json = { ...base, descendantBlocks: [] };
            for (let i = 0; i < 10_000; i++) nested = { ...base, descendantBlocks: [nested] };
            await rejects((r) => { r.descendantBlocks = [nested]; }, RangeError);
        });

        it("accepts null data, publicKey, signature and descendantBlocks", async () => {
            const empty = sendJson("");
            const chain = chainOf(empty);
            const reply: Json = { ...chain.block, data: null, descendantBlocks: null, publicKey: null, signature: null };
            const { ledger } = serve(chain, reply);
            const block = await nodeSendSource(ledger)(Hash.parse(empty.hash));
            expect((block as AccountBlock | null)?.hash.toString()).to.equal(empty.hash);
        });

        it("accepts a block that leaves out descendantBlocks", async () => {
            const chain = chainOf(base);
            const reply: Json = { ...chain.block };
            delete reply.descendantBlocks;
            const { ledger } = serve(chain, reply);
            const block = await nodeSendSource(ledger)(hash);
            expect((block as AccountBlock | null)?.hash.toString()).to.equal(base.hash);
        });

        it("leaves out data only as a parser failure", () =>
            countingParse(async (parsed) => {
                const chain = chainOf(base);
                const reply: Json = { ...chain.block };
                delete reply.data;
                const { ledger } = serve(chain, reply);
                await failsWith(() => nodeSendSource(ledger)(hash), TypeError);
                expect(parsed).to.have.length(1);
            }));

        it("drops pairedAccountBlock and token before parsing", () =>
            countingParse(async (parsed) => {
                const chain = chainOf(base);
                const reply = { ...chain.block, pairedAccountBlock: { data: { length: 1e9 } }, token: { name: "x" } };
                const { ledger } = serve(chain, reply);
                const block = await nodeSendSource(ledger)(hash);
                expect((block as AccountBlock | null)?.hash.toString()).to.equal(base.hash);
                expect(parsed).to.have.length(1);
                expect(parsed[0]).to.not.have.any.keys("pairedAccountBlock", "token");
            }));
    });

    it("accepts a send listed in the momentum its header binds", async () => {
        const chain = chainOf(base);
        const { ledger, asked } = serve(chain);
        const block = await nodeSendSource(ledger)(hash);
        expect((block as AccountBlock | null)?.hash.toString()).to.equal(base.hash);
        expect(asked).to.deep.equal([10]);
    });

    it("refuses a send whose amount is negated, which the hash does not cover", async () => {
        const signed: Json = { ...base, amount: "5" };
        signed.hash = blockHash(signed).toString();
        const chain = chainOf(signed);
        const sign = Hash.parse(signed.hash);
        const honest = serve(chain);
        expect(((await nodeSendSource(honest.ledger)(sign)) as AccountBlock | null)?.amount.toString()).to.equal("5");
        const negated = serve(chain, { ...chain.block, amount: "-5" });
        await failsWith(() => nodeSendSource(negated.ledger)(sign), state.LightClientError, "ErrBlockHash");
    });

    it("refuses a confirmation height that is not a momentum height without reading a header", async () => {
        // Zero is an integer the reply check accepts; the others fail
        // the reply check first.
        const cases: [number, new (...a: never[]) => Error][] = [
            [0, state.MomentumHeaderError], [-1, TypeError], [1.5, TypeError], [2 ** 53, TypeError],
        ];
        for (const [bad, type] of cases) {
            const chain = chainOf(base);
            const reply = { ...chain.block, confirmationDetail: { ...chain.block.confirmationDetail, momentumHeight: bad } };
            const { ledger, asked } = serve(chain, reply);
            await failsWith(() => nodeSendSource(ledger)(hash), type);
            expect(asked).to.deep.equal([]);
        }
    });

    describe("with a header source the caller gives", () => {
        const stub = (chain: Chain, failure?: Error) => {
            const asked: number[] = [];
            const headers: state.MomentumHeaderSource = {
                headerAt: async (height) => {
                    asked.push(height);
                    if (failure) throw failure;
                    return { header: chain.header, verified: true };
                },
                latest: async () => ({ header: chain.header, verified: true }),
            };
            return { headers, asked };
        };
        // The node answers no header request, so a read of its headers
        // fails.
        const noNodeHeaders = (chain: Chain) =>
            ledgerOf({
                "ledger.getAccountBlockByHash": () => chain.block,
                "ledger.getMomentumByHash": () => chain.momentum,
            }).ledger;

        it("proves the send under that source's header and no other", async () => {
            const chain = chainOf(base);
            const { headers, asked } = stub(chain);
            const block = await nodeSendSource(noNodeHeaders(chain), headers)(hash);
            expect((block as AccountBlock | null)?.hash.toString()).to.equal(base.hash);
            expect(asked).to.deep.equal([10]);
        });

        it("fails when that source refuses the header", async () => {
            const chain = chainOf(base);
            const refusal = new state.MomentumHeaderError("not final");
            const { headers } = stub(chain, refusal);
            await failsWith(() => nodeSendSource(noNodeHeaders(chain), headers)(hash), state.MomentumHeaderError, /not final/);
        });

        it("refuses a send its header's contentHash does not commit to", async () => {
            const chain = chainOf(base);
            const other = chainOf(base, sendJson("ZGVm"));
            const { headers } = stub({ ...chain, header: other.header });
            await failsWith(() => nodeSendSource(noNodeHeaders(chain), headers)(hash), state.LightClientError, "ErrContentHash");
        });

        it("reads Settlement through that source for height and proofs", async () => {
            const chain = chainOf(base);
            const { headers, asked } = stub(chain);
            const { ledger } = ledgerOf({ "ledger.getProof": () => ({ value: null, proof: "", root: h(0x99).toString() }) });
            const source = nodeSettlementSource(ledger, headers);
            expect(await source.height()).to.equal(10);
            let thrown: unknown;
            try {
                await source.batch(1, 0n, 10);
            } catch (error) {
                thrown = error;
            }
            expect(thrown).to.be.instanceOf(settlement.SettlementProofError);
            expect(asked).to.deep.equal([10]);
        });
    });

    it("returns null for an unconfirmed send without reading a header", async () => {
        const chain = chainOf(base);
        const { ledger, asked } = serve(chain, base);
        expect(await nodeSendSource(ledger)(hash)).to.equal(null);
        expect(asked).to.deep.equal([]);
    });

    it("returns null for an unknown send", async () => {
        const { ledger } = serve(chainOf(base), null);
        expect(await nodeSendSource(ledger)(hash)).to.equal(null);
    });

    it("fails with ErrBlockHash when the data differs from the hash", async () => {
        const chain = chainOf(base);
        const { ledger } = serve(chain, { ...chain.block, data: "ZGVm" });
        await failsWith(() => nodeSendSource(ledger)(hash), state.LightClientError, "ErrBlockHash");
    });

    it("fails with ErrBlockHash when the node answers another listed block", async () => {
        const other = sendJson("ZGVm");
        const chain = chainOf(other);
        const { ledger } = serve(chain);
        await failsWith(() => nodeSendSource(ledger)(hash), state.LightClientError, "ErrBlockHash");
    });

    it("fails with ErrContentHash when the content does not hash to the header's contentHash", async () => {
        const chain = chainOf(base);
        const extra = [...chain.momentum.content, { address: CALLER.toString(), hash: h(0x77).toString(), height: 6 }];
        const { ledger } = serve(chain, chain.block, { ...chain.momentum, content: extra });
        await failsWith(() => nodeSendSource(ledger)(hash), state.LightClientError, "ErrContentHash");
    });

    it("fails with ErrNotInContent when the content lists another block", async () => {
        const other = sendJson("ZGVm");
        const chain = chainOf(base, other);
        const { ledger } = serve(chain);
        await failsWith(() => nodeSendSource(ledger)(hash), state.LightClientError, "ErrNotInContent");
    });

    it("fails with MomentumHeaderError when the node has no momentum for the header", async () => {
        const chain = chainOf(base);
        const { ledger } = serve(chain, chain.block, null);
        await failsWith(() => nodeSendSource(ledger)(hash), state.MomentumHeaderError);
    });
});

describe("BatchRootCache", () => {
    const entry = (n: number, finalized: boolean) => ({ finalizeAtHeight: finalized ? 0n : 2n ** 64n - 1n, daHash: h(n) }) as unknown as SettlementBatchEntry;

    it("keeps a finalized entry per domain and batch", async () => {
        const reads: string[] = [];
        const source = {
            height: async () => 1,
            batch: async (domain: number, batch: bigint) => {
                reads.push(`${domain}:${batch}`);
                return entry(domain, true);
            },
        } as unknown as SettlementSource;
        const cache = new BatchRootCache(source);
        expect((await cache.find(1, 0n, 5))?.daHash.toString()).to.equal(h(1).toString());
        expect((await cache.find(2, 0n, 5))?.daHash.toString()).to.equal(h(2).toString());
        await cache.find(1, 0n, 6);
        await cache.find(2, 0n, 6);
        expect(reads).to.deep.equal(["1:0", "2:0"]);
    });

    it("keeps an entry once the read height reaches its finalizeAtHeight", async () => {
        let reads = 0;
        const source = {
            batch: async () => { reads++; return { finalizeAtHeight: 3n, daHash: h(1) } as unknown as SettlementBatchEntry; },
        } as unknown as SettlementSource;
        const cache = new BatchRootCache(source);
        expect((await cache.find(1, 0n, 3))?.isFinalized).to.equal(true);
        expect((await cache.find(1, 0n, 3))?.isFinalized).to.equal(true);
        expect((await cache.find(1, 0n, 4))?.isFinalized).to.equal(true);
        expect(reads).to.equal(1);
        expect((await cache.find(1, 0n, 2))?.isFinalized).to.equal(false);
        expect(reads).to.equal(2);
    });

    it("returns null for a batch Settlement does not hold and reads it again", async () => {
        let calls = 0;
        const source = { batch: async () => { calls++; return null; } } as unknown as SettlementSource;
        const cache = new BatchRootCache(source);
        expect(await cache.find(1, 0n, 5)).to.equal(null);
        expect(await cache.find(1, 0n, 5)).to.equal(null);
        expect(calls).to.equal(2);
    });
});
