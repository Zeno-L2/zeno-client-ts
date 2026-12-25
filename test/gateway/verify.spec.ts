import { expect } from "chai";
import { readFileSync } from "node:fs";
import {
    Address,
    BlockTypeEnum,
    Hash,
    PLASMA_ADDRESS,
    SETTLEMENT_ADDRESS,
    SettlementContract,
    ZNN_ZTS,
    settlement as sdkSettlement,
} from "znn-typescript-sdk";
import type { TokenStandard } from "znn-typescript-sdk";
import {
    GatewayClient,
    GatewayVerificationError,
    StaleAnswerError,
    UnknownDomainError,
    NotFoundError,
    OutboxKind,
    InputKind,
    ReceiptStatus,
    UnsupportedProfileError,
    mapGatewayError,
    ZenoWriter,
    decodeExecutionResult,
    encodeInput,
    merkleRoot,
    sha3,
    smtKey,
    wasmPathDerivation,
} from "../../src/index.js";
import type { ReadResult, SendBlock, SendSource, SettlementBatchEntry } from "../../src/index.js";
import { decodeU64s } from "../../src/gateway/wire.js";
import { body, entryOf, standIn } from "./settlement.js";
import type { BatchFn } from "./settlement.js";
import type { ProofAnswer } from "../../src/index.js";
import { atBatch, call, startReplay, syntheticError } from "./replay.js";
import type { RecordedCall, Replay } from "./replay.js";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const result = (name: string): Json => (call(name).response as { result: Json }).result;
/** A recorded result as the client hands it out: each u64 a bigint. */
const decoded = (value: unknown): Json => decodeU64s("zeno_getReceipt", value) as Json;

/**
 * Stands in for Settlement: batch entries built from the commitments the
 * recorded gateway returned for batches 0 and 3. The checks under test
 * compare a result against these entries, so a tampered entry plays the
 * part of a gateway that disagrees with L1.
 */
const batches: Record<string, Json> = { 0: result("getBatch by id"), 3: result("getBatch latest") };
const LATEST = BigInt(result("getBatch latest").batchId);

/**
 * Settlement with the recorded batches 0 and LATEST accepted, through a
 * closure that edits what it holds.
 */
const stand = (find: BatchFn) => standIn(find, { nextBatchId: LATEST + 1n });

/**
 * The recorded views, served at the batch a resolved `latest` names.
 */
const AT_LATEST = [
    "read contract", "read contract absent", "read storage", "read contractsByDeployer", "read module",
    "getProof", "getBatch latest",
].map(atBatch);
const settlement: BatchFn = async (_domain, id) => (batches[String(id)] ? entryOf(batches[String(id)]) : null);

const contractParams = call("read contract").params as [number, string, Record<string, unknown>];
const [DOMAIN, VIEW, PARAMS] = contractParams;

const SEND = call("getReceipt success").params[0] as string;
const SENDER = result("getReceipt success").sender as string;

/** A `UserSend` to Settlement from `SENDER` that calls `method` with `args`. */
const sendOf = (method: string, args: unknown[], tokenStandard: TokenStandard = ZNN_ZTS, amount: bigint = 0n): SendBlock => ({
    blockType: BlockTypeEnum.UserSend,
    address: Address.parse(SENDER),
    toAddress: SETTLEMENT_ADDRESS,
    tokenStandard,
    amount,
    data: Uint8Array.from(Buffer.from(SettlementContract.encodeCall(method, args).replace(/^0x/, ""), "hex")),
});

/** Stands in for the node: the blocks by send hash. */
const nodeOf = (blocks: Record<string, SendBlock>): SendSource => async (hash) => blocks[hash.toString()] ?? null;

/** Wraps a source and records the hashes it was asked for. */
const counting = <A extends unknown[], T>(inner: (...args: A) => Promise<T>) => {
    const seen: string[] = [];
    const source = async (...args: A): Promise<T> => {
        seen.push(String(args[0]));
        return inner(...args);
    };
    return { source, seen };
};

const RECORDED_PAYLOAD_HASH = result("getReceipt success").input.payloadHash as string;
const recordedSend = (): SendBlock =>
    sendOf("ChunkedInputFinalize", [result("getReceipt success").domainId, "0x" + RECORDED_PAYLOAD_HASH], ZNN_ZTS, 1n);

/** The node holding the recorded send, which it builds on the first read so that a test that reads no send never builds it. */
const recordedNode: SendSource = (hash) => nodeOf({ [SEND]: recordedSend() })(hash);

/** A response that replaces the recorded one for the same request. */
const tampered = (name: string, edit: (result: Json) => void): RecordedCall => {
    const source = AT_LATEST.find((c) => c.name.startsWith(`${name} at batch`)) ?? call(name);
    const response = clone(source.response) as { result: Json };
    edit(response.result);
    return { ...source, name: `tampered ${name}`, response: response as RecordedCall["response"] };
};

const flipHex = (hex: string, at: number) => {
    const bytes = Buffer.from(hex, "hex");
    bytes[at] ^= 0x01;
    return bytes.toString("hex");
};

async function rejection(promise: Promise<unknown>): Promise<GatewayVerificationError> {
    try {
        await promise;
    } catch (error) {
        expect(error).to.be.instanceOf(GatewayVerificationError);
        return error as GatewayVerificationError;
    }
    throw new Error("expected a GatewayVerificationError");
}

async function withReplay<T>(extra: RecordedCall[], use: (replay: Replay) => Promise<T>): Promise<T> {
    const replay = await startReplay([...extra, call("getReceiptProof"), ...AT_LATEST]);
    try {
        return await use(replay);
    } finally {
        await replay.close();
    }
}

async function withClient<T>(
    extra: RecordedCall[],
    use: (client: GatewayClient) => Promise<T>,
    source: BatchFn | null = settlement,
    sends: SendSource | null = recordedNode
): Promise<T> {
    return withReplay(extra, async (replay) => {
        const client = await GatewayClient.connect(replay.url, { settlement: source ? stand(source) : undefined, sends: sends ?? undefined });
        try {
            return await use(client);
        } finally {
            client.close();
        }
    });
}

describe("gateway verification", () => {
    describe("a recorded contract read", () => {
        it("verifies its five proofs, the Settlement root and the derived paths", () =>
            withClient([], async (client) => {
                const read = await client.read(DOMAIN, VIEW, PARAMS);
                expect(read.check).to.deep.equal({ proofs: 5, rootChecked: true, pathsChecked: true });
            }));

        it("verifies an absent contract through absence proofs", () =>
            withClient([], async (client) => {
                const [domain, view, params] = call("read contract absent").params as [number, string, Record<string, unknown>];
                const read = await client.read(domain, view, params);
                expect(read.check).to.deep.equal({ proofs: 5, rootChecked: true, pathsChecked: true });
            }));

        it("verifies an absent storage key", () =>
            withClient([], async (client) => {
                const [domain, view, params] = call("read storage").params as [number, string, Record<string, unknown>];
                expect((await client.read(domain, view, params)).check.pathsChecked).to.equal(true);
            }));

        it("leaves rootChecked false without a Settlement source", () =>
            withClient([], async (client) => {
                const read = await client.read(DOMAIN, VIEW, PARAMS);
                expect(read.check).to.deep.equal({ proofs: 5, rootChecked: false, pathsChecked: true });
            }, null));

        it("reports a view without state proofs as not path checked", () =>
            withClient([], async (client) => {
                const [domain, view, params] = call("read contractsByDeployer").params as [number, string, Record<string, unknown>];
                const read = await client.read(domain, view, params);
                expect(read.check).to.deep.equal({ proofs: 0, rootChecked: true, pathsChecked: false });
            }));

        it("compares a result the gateway did not mark verified", () => {
            // Batch 0's genuine view, relabelled as the newest batch.
            const source = call("read contract at batch 0");
            const relabelled: RecordedCall = {
                ...source,
                params: [...source.params.slice(0, 3), LATEST.toString()],
                response: {
                    ...source.response,
                    result: { ...(source.response.result as Json), batchId: LATEST.toString(), verified: false },
                },
            };
            return withClient([relabelled], async (client) => {
                const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
                expect(error.check).to.equal("batch root");
            });
        });
    });

    describe("tampering", () => {
        const readFails = async (edit: (r: Json) => void, check: string, detail?: RegExp) =>
            withClient([tampered("read contract", edit)], async (client) => {
                const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
                expect(error.check).to.equal(check);
                if (detail) expect(error.message).to.match(detail);
            });

        it("rejects a proof whose value was changed", () =>
            readFails((r) => { r.proofs[0].value = flipHex(r.proofs[0].value, 0); }, "inclusion proof"));

        it("rejects a proof whose bytes were changed", () =>
            readFails((r) => { r.proofs[0].proof = r.proofs[0].proof.slice(0, 200) + flipHex(r.proofs[0].proof.slice(200, 202), 0) + r.proofs[0].proof.slice(202); }, "inclusion proof"));

        it("rejects a different state root than the proofs commit to", () =>
            readFails((r) => { r.postStateRoot = flipHex(r.postStateRoot, 5); }, "inclusion proof"));

        it("rejects an inclusion proof sent as an absence proof", () =>
            readFails((r) => { r.proofs[3].present = true; r.proofs[3].value = "00"; }, "inclusion proof"));

        it("rejects a result field that the proven leaves do not give", () =>
            readFails((r) => { r.result.codeHash = flipHex(r.result.codeHash, 0); }, "path derivation", /codeHash/));

        it("rejects an upgrade policy that differs from the proven leaf", () =>
            readFails((r) => { r.result.upgradePolicy = "OWNER_UPGRADEABLE"; }, "path derivation", /upgradePolicy/));

        it("rejects proofs returned for other paths", () =>
            readFails((r) => { [r.proofs[0], r.proofs[1]] = [r.proofs[1], r.proofs[0]]; }, "paths"));

        it("rejects an owner address the proven leaf does not vouch for", () =>
            readFails((r) => { r.result.owner = "z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp"; }, "path derivation", /owner/));

        it("rejects a state root that differs from Settlement's", () => {
            const wrong: BatchFn = async (domain, id) => {
                const entry = await settlement(domain, id);
                return entry && { ...entry, postStateRoot: Hash.parse(flipHex(entry.postStateRoot.toString(), 0)) };
            };
            return withClient([], async (client) => {
                const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
                expect(error.check).to.equal("batch root");
            }, wrong);
        });

        it("rejects a batch Settlement does not know", () =>
            withClient([], async (client) => {
                const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
                expect(error.check).to.equal("batch root");
            }, async () => null));

        it("rejects a finalized tag for a batch Settlement does not report as finalized", () => {
            const source = call("read contract");
            const finalized: RecordedCall = { ...source, name: "finalized read", params: [...source.params, "finalized"] };
            return withClient([finalized], async (client) => {
                const error = await rejection(client.read(DOMAIN, VIEW, PARAMS, "finalized"));
                expect(error).to.be.instanceOf(StaleAnswerError);
                expect(error.check).to.equal("height lag");
                expect(error.message).to.match(/has not finalized/);
            });
        });
    });

    describe("getProof", () => {
        const [domain, paths] = call("getProof").params as [number, string[]];

        it("verifies each proof", () =>
            withClient([], async (client) => {
                const proof = await client.getProof(domain, paths);
                expect(proof.check).to.deep.equal({ proofs: 1, rootChecked: true, pathsChecked: true });
            }));

        it("rejects proofs for a path that was not requested", () =>
            withClient([], async (client) => {
                const other = flipHex(paths[0], 0);
                const source = call("getProof");
                const swapped: RecordedCall = { ...source, params: [domain, [other], LATEST.toString()] };
                const error = await rejection(withReplayClient(swapped, (c) => c.getProof(domain, [other])));
                expect(error.check).to.equal("paths");
                void client;
            }));
    });

    describe("getBatch", () => {
        it("checks every commitment against Settlement", () =>
            withClient([], async (client) => {
                expect((await client.getBatch(1)).check.rootChecked).to.equal(true);
            }));

        it("rejects a commitment that differs from Settlement's", () =>
            withClient([tampered("getBatch latest", (r) => { r.receiptRoot = flipHex(r.receiptRoot, 2); })], async (client) => {
                const error = await rejection(client.getBatch(1));
                expect(error.check).to.equal("batch commitment");
                expect(error.message).to.match(/receiptRoot/);
            }));
    });

    describe("contracts profile", () => {
        it("reads the features and verified views", () =>
            withClient([], async (client) => {
                const contracts = await client.contracts(1);
                expect(contracts.features).to.deep.equal({
                    upgrade: true,
                    ownershipTransfer: true,
                    storageQuota: true,
                    payableCalls: true,
                    deposits: true,
                    nativeAddresses: false,
                });
                expect(contracts.interfaceEncodings).to.deep.equal(["zeno-selector-v1"]);
                const contract = await contracts.contract(PARAMS.contractId as string);
                expect(body<{ result: { upgradePolicy: string } }>(contract).result.upgradePolicy).to.equal("IMMUTABLE");
                expect(contract.check.pathsChecked).to.equal(true);
            }));

        it("returns a module that hashes to its source code hash", () =>
            withClient([], async (client) => {
                const contracts = await client.contracts(1);
                const [, , params] = call("read module").params as [number, string, { sourceCodeHash: string }];
                const module = await contracts.module(params.sourceCodeHash);
                expect(module.module.length).to.be.greaterThan(0);
                expect(Buffer.from(module.module).subarray(0, 4).toString("hex")).to.equal("0061736d");
            }));

        it("rejects a module whose bytes were changed", () =>
            withClient([tampered("read module", (r) => { r.result.module = flipHex(r.result.module, 10); })], async (client) => {
                const contracts = await client.contracts(1);
                const [, , params] = call("read module").params as [number, string, { sourceCodeHash: string }];
                const error = await rejection(contracts.module(params.sourceCodeHash));
                expect(error.check).to.equal("module hash");
            }));

        it("throws UnsupportedProfileError for a domain without contracts/1", () =>
            withClient([tampered("chainInfo", (r) => { r.profiles = []; })], async (client) => {
                let thrown: unknown;
                try {
                    await client.contracts(1);
                } catch (error) {
                    thrown = error;
                }
                expect(thrown).to.be.instanceOf(UnsupportedProfileError);
            }));

        it("refuses the native address views when the flag is unset", () =>
            withClient([], async (client) => {
                const contracts = await client.contracts(1);
                let thrown: unknown;
                try {
                    await contracts.resolveNativeAddress("z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f");
                } catch (error) {
                    thrown = error;
                }
                expect(thrown).to.be.instanceOf(UnsupportedProfileError);
            }));
    });

    describe("verifyReceipt", () => {
        const OTHER_SEND = result("getBatch by id").inputs[1].sendHash as string;
        const receipt = (): Json => decoded(result("getReceipt success"));

        it("tracks a send other than the batch's other input", () => {
            expect(OTHER_SEND).to.not.equal(SEND);
        });

        const verify = (
            edit: ((r: Json) => void) | null,
            extra: RecordedCall[] = [],
            source: BatchFn | null = settlement
        ) => {
            const r = receipt();
            edit?.(r);
            return withClient(extra, (client) => client.verifyReceipt(SEND, r as never), source);
        };
        const fails = (
            edit: ((r: Json) => void) | null, check: string, detail?: RegExp, extra: RecordedCall[] = [],
            sends: SendSource | null = nodeOf({ [SEND]: recordedSend() }), source: BatchFn | null = settlement
        ) =>
            withClient(extra, async (client) => {
                const r = receipt();
                edit?.(r);
                const error = await rejection(client.verifyReceipt(SEND, r as never));
                expect(error.check).to.equal(check);
                if (detail) expect(error.message).to.match(detail);
            }, source, sends);
        const plain = async (promise: Promise<unknown>): Promise<Error> => {
            try {
                await promise;
            } catch (error) {
                expect(error).to.be.instanceOf(Error);
                expect(error).to.not.be.instanceOf(GatewayVerificationError);
                return error as Error;
            }
            throw new Error("expected an Error");
        };
        const pending = (r: Json) => { r.tag = "pending"; };
        const withDomain2 = () => nodeOf({ [SEND]: sendOf("ChunkedInputFinalize", [2, "0x" + RECORDED_PAYLOAD_HASH], ZNN_ZTS, 1n) });
        const withOtherSender = () => nodeOf({ [SEND]: { ...recordedSend(), address: PLASMA_ADDRESS } });

        it("accepts the recorded receipt, including its decoded input, without reading the bundle", () =>
            withReplay([], async (replay) => {
                const node = counting(nodeOf({ [SEND]: recordedSend() }));
                const client = await GatewayClient.connect(replay.url, { settlement: stand(settlement), sends: node.source });
                try {
                    expect(await client.verifyReceipt(SEND, receipt() as never)).to.equal(true);
                    expect(replay.requests.map((x) => x.method)).to.not.include("zeno_getBundle");
                    expect(node.seen).to.deep.equal([SEND]);
                } finally {
                    client.close();
                }
            }));

        it("returns false for a finalized receipt whose batch Settlement has not finalized", async () => {
            expect(await verify((r) => { r.tag = "finalized"; })).to.equal(false);
        });

        it("checks a receipt the gateway did not mark verified", async () => {
            const lie = (r: Json) => {
                r.tag = "pending";
                r.verified = false;
                r.receipt.status = "REVERT";
                r.returnData = "";
            };
            await fails(lie, "receipt leaf");
            expect(await verify((r) => { r.verified = false; })).to.equal(true);
        });

        it("accepts a finalized receipt for a finalized batch", async () => {
            const finalized: BatchFn = async () => entryOf(batches[0], true);
            expect(await verify((r) => { r.tag = "finalized"; }, [], finalized)).to.equal(true);
        });

        it("returns false for a pending receipt whose batch Settlement does not hold, after one send read and one Settlement read", () =>
            withReplay([], async (replay) => {
                const node = counting(nodeOf({ [SEND]: recordedSend() }));
                const holds = standIn({});
                const client = await GatewayClient.connect(replay.url, { settlement: holds, sends: node.source });
                try {
                    const before = replay.requests.length;
                    const r = receipt();
                    pending(r);
                    expect(await client.verifyReceipt(SEND, r as never)).to.equal(false);
                    expect(replay.requests.length).to.equal(before);
                    expect(node.seen).to.deep.equal([SEND]);
                    expect(holds.reads).to.deep.equal(["batch 1 0 @1"]);
                } finally {
                    client.close();
                }
            }));

        it("rejects a receipt for another send than the tracked one before any read", () =>
            withReplay([], async (replay) => {
                const batchReads = counting(settlement);
                const node = counting(nodeOf({ [SEND]: recordedSend() }));
                const client = await GatewayClient.connect(replay.url, { settlement: stand(batchReads.source), sends: node.source });
                try {
                    const before = replay.requests.length;
                    const error = await rejection(client.verifyReceipt(OTHER_SEND, receipt() as never));
                    expect(error.check).to.equal("send binding");
                    expect(error.message).to.match(/receipt is for send "01ee/);
                    expect(replay.requests.length).to.equal(before);
                    expect(batchReads.seen).to.deep.equal([]);
                    expect(node.seen).to.deep.equal([]);
                } finally {
                    client.close();
                }
            }));

        it("rejects a tag that is not pending, latest or finalized", async () => {
            await fails((r) => { r.tag = "safe"; }, "receipt structure", /tag/);
            await fails((r) => { r.tag = "Latest"; }, "receipt structure", /tag/);
        });

        it("bounds a gateway string in the message", async () => {
            const error = await rejection(verify((r) => { r.tag = "x".repeat(5000); }));
            expect(error.check).to.equal("receipt structure");
            expect(error.message.length).to.be.lessThan(200);
        });

        it("rejects a receipt whose leaf commits another send's input", () =>
            withClient([{ ...call("getReceiptProof"), params: [OTHER_SEND] }], async (client) => {
                const r = receipt();
                r.sendHash = OTHER_SEND;
                const error = await rejection(client.verifyReceipt(OTHER_SEND, r as never));
                expect(error.check).to.equal("input hash");
                expect(error.message).to.match(/is not the ChunkedInputFinalize of this send and payload/);
            }, settlement, nodeOf({ [OTHER_SEND]: recordedSend() })));

        it("rejects a receipt field the Settlement-committed leaf does not give", async () => {
            await fails((r) => { r.receipt.status = "REVERT"; }, "receipt leaf", /status/);
            await fails((r) => { r.receipt.status = "success"; }, "receipt leaf", /status/);
            await fails((r) => { r.receipt.gasUsed = 1; }, "receipt leaf", /gasUsed/);
        });

        it("rejects return data the leaf's returnHash does not cover", async () => {
            await fails((r) => { r.returnData = flipHex(r.returnData, 40); }, "return hash");
            await fails((r) => { r.returnData = ""; }, "return hash");
            await fails((r) => { r.returnData += "0"; }, "receipt structure", /returnData/);
        });

        it("rejects a decoded input that differs from the input bytes", () =>
            fails((r) => { r.input.kind = "UpgradeContract"; }, "input", /kind/));

        it("rejects a sidecar that does not hash to Settlement's receiptRoot", async () => {
            const sidecar = tampered("getReceiptSidecar", (x) => { x.sidecar = flipHex(x.sidecar, 100); });
            await fails(null, "receipt root", undefined, [sidecar]);
        });

        it("rejects a truncated sidecar as a structure failure", async () => {
            const sidecar = tampered("getReceiptSidecar", (x) => { x.sidecar = x.sidecar.slice(0, -2); });
            await fails(null, "receipt structure", /sidecar/, [sidecar]);
        });

        it("rejects a send whose rebuilt input does not hash to the leaf's inputHash", () => {
            const flipped = flipHex(RECORDED_PAYLOAD_HASH, 0);
            return fails(null, "input hash", /is not the ChunkedInputFinalize of this send and payload/, [],
                nodeOf({ [SEND]: sendOf("ChunkedInputFinalize", [1, "0x" + flipped], ZNN_ZTS, 1n) }));
        });

        it("passes a missing sidecar through as NotFoundError, after both bindings", () =>
            withClient([syntheticError("zeno_getReceiptSidecar", [batches[0].daHash], -32004, "sidecar not found")], async (client) => {
                const error = await plain(client.verifyReceipt(SEND, receipt() as never));
                expect(error).to.be.instanceOf(NotFoundError);
            }));

        it("passes an error the send source throws through unchanged", () =>
            withClient([], async (client) => {
                const error = await plain(client.verifyReceipt(SEND, receipt() as never));
                expect(error.message).to.equal("node unreachable");
            }, settlement, async () => { throw new Error("node unreachable"); }));

        it("throws a plain error when the node has no block for the send, at latest and pending", async () => {
            for (const tag of ["latest", "pending"]) {
                await withReplay([], async (replay) => {
                    const batchReads = counting(settlement);
                    const client = await GatewayClient.connect(replay.url, { settlement: stand(batchReads.source), sends: nodeOf({}) });
                    try {
                        const before = replay.requests.length;
                        const r = receipt();
                        r.tag = tag;
                        const error = await plain(client.verifyReceipt(SEND, r as never));
                        expect(error.message).to.match(/no account block/);
                        expect(replay.requests.length).to.equal(before);
                        expect(batchReads.seen).to.deep.equal([]);
                    } finally {
                        client.close();
                    }
                });
            }
        });

        it("rejects a block that is not a UserSend to Settlement", async () => {
            const notSettlement = nodeOf({ [SEND]: { ...recordedSend(), toAddress: PLASMA_ADDRESS } });
            const notUserSend = nodeOf({ [SEND]: { ...recordedSend(), blockType: BlockTypeEnum.ContractSend } });
            await fails(null, "send block", /not a send to Settlement/, [], notSettlement);
            await fails(null, "send block", /not a send to Settlement/, [], notUserSend);
        });

        it("rejects call data that is not an input method or does not decode", async () => {
            await fails(null, "send block", /not an input method/, [], nodeOf({ [SEND]: sendOf("SubmitBatch", ["0x00"]) }));
            await fails(null, "send block", /does not decode/, [], nodeOf({ [SEND]: { ...recordedSend(), data: new Uint8Array(0) } }));
            await fails(null, "send block", /does not decode/, [],
                nodeOf({ [SEND]: { ...recordedSend(), data: recordedSend().data.subarray(0, recordedSend().data.length - 1) } }));
        });

        it("rejects a send whose call data names another domain than the receipt", () =>
            fails(null, "domain binding", /calls domain 2/, [], withDomain2()));

        it("rejects a send from another account than the receipt's sender", async () => {
            await fails(null, "sender binding", /not the receipt's sender/, [], withOtherSender());
            await fails((r) => { r.sender = PLASMA_ADDRESS.toString(); }, "sender binding", /not the receipt's sender/);
        });

        it("binds the domain and the sender of a pending receipt without any gateway request", async () => {
            const cases: [SendSource, string][] = [
                [withDomain2(), "domain binding"],
                [withOtherSender(), "sender binding"],
                [nodeOf({ [SEND]: { ...recordedSend(), toAddress: PLASMA_ADDRESS } }), "send block"],
            ];
            for (const [node, check] of cases) {
                await withReplay([], async (replay) => {
                    const client = await GatewayClient.connect(replay.url, { sends: node });
                    try {
                        const r = receipt();
                        pending(r);
                        const error = await rejection(client.verifyReceipt(SEND, r as never));
                        expect(error.check).to.equal(check);
                        expect(replay.requests.length).to.equal(0);
                    } finally {
                        client.close();
                    }
                });
            }
        });

        it("binds the domain and the sender before it asks Settlement for the batch", async () => {
            const none: BatchFn = async () => null;
            await fails(null, "domain binding", undefined, [], withDomain2(), none);
            await fails(null, "sender binding", undefined, [], withOtherSender(), none);
        });

        it("rejects a pending receipt that lacks sender or whose sender is not a string", async () => {
            await fails((r) => { pending(r); delete r.sender; }, "receipt structure", /lacks sender/);
            await fails((r) => { pending(r); r.sender = 5; }, "receipt structure", /sender is not a string/);
        });

        it("returns false for a latest receipt whose batch Settlement does not hold", () =>
            withClient([], async (client) => {
                expect(await client.verifyReceipt(SEND, receipt() as never)).to.equal(false);
            }, async () => null));

        it("needs a settlement source, at latest and pending", () =>
            withClient([], async (client) => {
                for (const edit of [null, pending]) {
                    const r = receipt();
                    edit?.(r);
                    const error = await plain(client.verifyReceipt(SEND, r as never));
                    expect(error.message).to.match(/needs a settlement source/);
                }
            }, null));

        it("needs a send source, at latest and pending", () =>
            withClient([], async (client) => {
                for (const edit of [null, pending]) {
                    const r = receipt();
                    edit?.(r);
                    const error = await plain(client.verifyReceipt(SEND, r as never));
                    expect(error.message).to.match(/needs a send source/);
                }
            }, settlement, null));

        it("rejects a result that is not an object as a structure failure", async () => {
            await fails((r) => { r.receipt = null; }, "receipt structure", /receipt/);
            const error = await rejection(withClient([], (client) => client.verifyReceipt(SEND, null as never)));
            expect(error.check).to.equal("receipt structure");
        });

        it("rejects keys the check did not verify on the result", () =>
            fails((r) => { r.decoded = "Settlement confirmed"; }, "receipt structure", /unexpected key "decoded"/));

        describe("events and outbox items built from the conformance suites", () => {
            const suite: { vectors: Json[] } = JSON.parse(
                readFileSync(new URL("../fixtures/serialization-conformance-v1.json", import.meta.url), "utf8")
            );
            const executionSuite: { vectors: Json[] } = JSON.parse(
                readFileSync(new URL("../fixtures/execution-conformance-v1.json", import.meta.url), "utf8")
            );
            const vector = (id: string): Json => {
                const v = suite.vectors.find((x) => x.id === id) ?? executionSuite.vectors.find((x) => x.id === id);
                if (!v) throw new Error(`missing vector ${id}`);
                return v;
            };
            const ZERO = new Uint8Array(32);
            const zeroHash = new Hash(Buffer.alloc(32));
            const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
            const suiteInput = Uint8Array.from(Buffer.from(vector("CV-INPUTROOT-1").inputs[0].encoded_hex, "hex"));
            const suiteInputs: string[] = vector("CV-INPUTROOT-1").inputs.map((x: Json) => x.encoded_hex);
            const sendHash = hex(suiteInput.subarray(1, 33));

            /**
             * The tail fields of inputs 0 to 2 of CV-INPUTROOT-1,
             * keyed by input index, in the reader's JSON form.
             */
            const wanted: Record<number, Json> = {
                0: { kind: "CallL2", inputKind: 0, targetContract: "11".repeat(32), plasmaLimit: 100n, depositAsset: "0000000000000000000000000000000000000000000014e66318c6318c6318c6", depositAmount: "1", payload: "63616c6c" },
                1: { kind: "Deposit", inputKind: 1, targetContract: "13".repeat(32), plasmaLimit: 200n, depositAsset: "0000000000000000000000000000000000000000000004066318c6318c6318c6", depositAmount: "2" },
                2: { kind: "BuyStorage", inputKind: 7, contractId: "23".repeat(32), bytes: 4096n },
            };
            const h0x = (x: string) => "0x" + x;
            const assetStandard = (asset: string) => sdkSettlement.ztsFromAssetId(Hash.parse(asset));
            /** The L1 send behind each input of CV-INPUTROOT-1, in domain 1. */
            const SUITE_SENDS: Record<number, SendBlock> = {
                0: sendOf("CallL2", [1, h0x(wanted[0].targetContract), 100n, h0x(wanted[0].payload)], assetStandard(wanted[0].depositAsset), 1n),
                1: sendOf("Deposit", [1, h0x(wanted[1].targetContract), 200n], assetStandard(wanted[1].depositAsset), 2n),
                2: sendOf("BuyStorage", [1, h0x(wanted[2].contractId), 4096n], ZNN_ZTS, 1n),
            };

            /** A ChunkedInputFinalize canonical input, as literal bytes (go-zenon TestChunkedInputRecord_InputEncoding). */
            const KIND8 = Uint8Array.from(Buffer.from(
                "08" + "24".repeat(32) + "25".repeat(32) + "0000000000000064" + "26".repeat(32) + "0000000000001000" +
                    "27".repeat(32),
                "hex"
            ));
            /** A finalize send attaches the payload fee in ZNN, which Settlement requires. */
            const FINALIZE_SEND = sendOf("ChunkedInputFinalize", [1, "0x" + "26".repeat(32)], ZNN_ZTS, 1n);

            const flipByte = (bytes: Uint8Array, at: number, to?: number) => {
                const copy = Uint8Array.from(bytes);
                copy[at] = to ?? copy[at] ^ 0x01;
                return copy;
            };

            /** One domain 1, batch 9 around the ExecutionResult of a suite vector. */
            const builtBatch = (
                id: string,
                shape: { leafBatch?: bigint; twice?: boolean; input?: number; status?: number; gasUsed?: bigint; send?: SendBlock; encoded?: Uint8Array } = {}
            ) => {
                const encoded: string = vector(id).encoded_hex ?? vector(id).execution_result_blob_hex;
                const input = shape.encoded ?? Uint8Array.from(Buffer.from(suiteInputs[shape.input ?? 0], "hex"));
                const sendHash = hex(input.subarray(1, 33));
                const send = shape.send ?? SUITE_SENDS[shape.input ?? 0];
                const decoded = decodeExecutionResult(Uint8Array.from(Buffer.from(encoded, "hex")));
                const I = decoded.globalInputIndex;
                const inSuite = (bytes: Uint8Array) => {
                    expect(encoded).to.contain(hex(bytes));
                    return bytes;
                };

                const eventBytes = decoded.events.map((e) =>
                    inSuite(new ZenoWriter().bytes32(e.contractId.getBytes()).u64(e.inputIndex).u32(e.eventIndex)
                        .list(e.topics, (w, t) => w.bytes32(t.getBytes())).bytes(e.data).finish()));
                const outboxBytes = decoded.outbox.map((m) => {
                    const w = new ZenoWriter().bytes32(m.sourceContract.getBytes()).u64(m.inputIndex).u32(m.outboxIndex);
                    if (m.kind === OutboxKind.L2_DELIVERY) {
                        w.u8(m.kind).bytes32(m.targetContract.getBytes());
                    } else if (m.kind === OutboxKind.L1_WITHDRAWAL) {
                        w.u8(m.kind).address(m.recipient.getBytes()).bytes32(m.assetId.getBytes()).u256(m.amount);
                    } else {
                        w.u8(m.kind).bytes32(m.assetId.getBytes()).u256(m.amount);
                    }
                    return inSuite(w.bytes(m.payload).finish());
                });

                const returnHash = decoded.returnData.length === 0 ? ZERO : sha3(decoded.returnData);
                const leaf = new ZenoWriter().u16(1).u64(I).bytes32(sha3(input)).u64(shape.leafBatch ?? 9n)
                    .bytes32(ZERO).bytes32(ZERO).u8(shape.status ?? ReceiptStatus.SUCCESS).u64(shape.gasUsed ?? 1000n).i32(0).bytes32(ZERO)
                    .bytes32(returnHash).bytes32(merkleRoot(eventBytes).getBytes()).u32(eventBytes.length)
                    .bytes32(merkleRoot(outboxBytes).getBytes()).u32(outboxBytes.length).finish();
                const leaves = shape.twice ? [leaf, leaf] : [leaf];
                const sidecar = new ZenoWriter().list(leaves, (w, l) => w.bytes(l)).finish();
                const daHash = hex(sha3(sidecar));
                const entry: SettlementBatchEntry = {
                    preStateRoot: zeroHash, postStateRoot: zeroHash,
                    receiptRoot: merkleRoot(leaves), outboxRoot: zeroHash,
                    daHash: Hash.parse(daHash), finalizeAtHeight: 2n ** 64n - 1n,
                };
                const reply = (method: string, field: string, value: string): RecordedCall => ({
                    name: `built ${method}`,
                    method,
                    params: [daHash],
                    response: { jsonrpc: "2.0", id: 1, result: { domainId: 1, batchId: "9", verified: true, daHash, [field]: value } },
                });
                const sends = nodeOf({ [sendHash]: send });

                const inputBytes = (from: number, to: number) => hex(input.subarray(from, to));
                const receipt: Json = {
                    domainId: 1, batchId: 9n, verified: true, tag: "latest", globalInputIndex: I, sendHash,
                    sender: SENDER,
                    receipt: {
                        inputIndex: I, inputHash: hex(sha3(input)), batchId: 9n, contractId: hex(ZERO), codeHash: hex(ZERO),
                        status: "SUCCESS", gasUsed: 1000n, abortCode: 0, stateDiffHash: hex(ZERO), returnHash: hex(returnHash),
                        eventRoot: merkleRoot(eventBytes).toString(), eventCount: eventBytes.length,
                        outboxRoot: merkleRoot(outboxBytes).toString(), outboxCount: outboxBytes.length,
                    },
                    returnData: hex(decoded.returnData),
                    events: decoded.events.map((e) => ({
                        contractId: e.contractId.toString(), inputIndex: e.inputIndex, eventIndex: e.eventIndex,
                        topics: e.topics.map((t) => t.toString()), data: hex(e.data),
                    })),
                    outbox: decoded.outbox.map((m) => ({
                        outboxId: sdkSettlement.outboxId(1, 9n, m.inputIndex, m.outboxIndex).toString(),
                        sourceContract: m.sourceContract.toString(), inputIndex: m.inputIndex, outboxIndex: m.outboxIndex,
                        kind: ["L2_DELIVERY", "L1_WITHDRAWAL", "L1_BURN"][m.kind],
                        targetContract: m.kind === OutboxKind.L2_DELIVERY ? m.targetContract.toString() : null,
                        recipient: m.kind === OutboxKind.L1_WITHDRAWAL ? m.recipient.toString() : null,
                        assetId: m.kind === OutboxKind.L2_DELIVERY ? null : m.assetId.toString(),
                        amount: m.kind === OutboxKind.L2_DELIVERY ? null : m.amount.toString(),
                        payload: hex(m.payload),
                    })),
                    input: {
                        kind: "CallL2", inputKind: 0, sourceAccountBlockHash: inputBytes(1, 33),
                        targetContract: inputBytes(33, 65), plasmaLimit: 100n, depositAsset: inputBytes(73, 105),
                        depositAmount: "1", payload: "63616c6c",
                    },
                };
                const source: BatchFn = async () => entry;
                const extra = [reply("zeno_getReceiptSidecar", "sidecar", hex(sidecar))];
                return { receipt, source, extra, sendHash, sends };
            };

            const check = (id: string, edit?: (r: Json) => void, shape?: Parameters<typeof builtBatch>[1]) => {
                const { receipt, source, extra, sends } = builtBatch(id, shape);
                edit?.(receipt);
                return withClient(extra, (client) => client.verifyReceipt(sendHash, receipt as never), source, sends);
            };
            const checkFails = async (
                id: string, edit: (r: Json) => void, name: string, detail?: RegExp, shape?: Parameters<typeof builtBatch>[1]
            ) => {
                const error = await rejection(check(id, edit, shape));
                expect(error.check).to.equal(name);
                if (detail) expect(error.message).to.match(detail);
            };
            const ZERO_ADDRESS = SENDER;

            it("accepts a receipt with an event and an outbox item, and one with 33 outbox items", async () => {
                expect(await check("CV-RESULT-1")).to.equal(true);
                expect(await check("CV-RESULT-OUTBOX-1")).to.equal(true);
            });

            it("rejects events that differ from the leaf's eventRoot", async () => {
                await checkFails("CV-RESULT-1", (r) => { r.events[0].data = flipHex(r.events[0].data, 0); }, "event root");
                await checkFails("CV-RESULT-1", (r) => { r.events[0].topics[0] = flipHex(r.events[0].topics[0], 0); }, "event root");
                await checkFails("CV-RESULT-1", (r) => { r.events = []; }, "event root");
            });

            it("rejects outbox items that differ from the leaf's outboxRoot", async () => {
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].targetContract = flipHex(r.outbox[0].targetContract, 0); }, "outbox root");
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].payload = flipHex(r.outbox[0].payload, 0); }, "outbox root");
                await checkFails("CV-RESULT-1", (r) => { r.outbox = []; }, "outbox root");
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].recipient = ZERO_ADDRESS; }, "outbox root", /carries recipient/);
            });

            it("rejects a refund or an outbox item the gateway altered", async () => {
                const last = (r: Json) => r.outbox[r.outbox.length - 1];
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).amount = String(BigInt(last(r).amount) + 1n); }, "outbox root");
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).recipient = ZERO_ADDRESS; }, "outbox root");
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).amount = "0x" + BigInt(last(r).amount).toString(16); }, "receipt structure", /amount/);
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { r.outbox[0].outboxId = flipHex(r.outbox[0].outboxId, 0); }, "outbox id");
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { r.outbox[0].kind = "L3_SOMETHING"; }, "outbox root", /unknown kind/);
            });

            describe("an L1 burn", () => {
                const burn = (r: Json): Json => r.outbox[0];

                it("accepts the burn of CV-CUSTODY-7", async () => {
                    expect(await check("CV-CUSTODY-7")).to.equal(true);
                });

                it("rejects a burn item the gateway altered", async () => {
                    const id = "CV-CUSTODY-7";
                    await checkFails(id, (r) => { burn(r).amount = String(BigInt(burn(r).amount) + 1n); }, "outbox root");
                    await checkFails(id, (r) => { burn(r).assetId = flipHex(burn(r).assetId, 0); }, "outbox root");
                    await checkFails(id, (r) => { burn(r).payload = "00"; }, "outbox root");
                    await checkFails(id, (r) => { burn(r).recipient = ZERO_ADDRESS; }, "outbox root", /carries recipient/);
                    await checkFails(id, (r) => { burn(r).targetContract = "00".repeat(32); }, "outbox root", /carries targetContract/);
                    await checkFails(id, (r) => { burn(r).assetId = null; }, "outbox root", /lacks assetId/);
                    await checkFails(id, (r) => { burn(r).amount = null; }, "outbox root", /lacks amount/);
                    await checkFails(id, (r) => { burn(r).kind = "L1_WITHDRAWAL"; }, "outbox root", /lacks recipient/);
                });

                it("rejects a non-decimal amount and a wrong outbox id", async () => {
                    await checkFails("CV-CUSTODY-7", (r) => { burn(r).amount = "0x12c"; }, "receipt structure", /amount/);
                    await checkFails("CV-CUSTODY-7", (r) => { burn(r).outboxId = flipHex(burn(r).outboxId, 0); }, "outbox id");
                });

                it("rejects a withdrawal named as a burn", () =>
                    checkFails(
                        "CV-RESULT-OUTBOX-1",
                        (r) => { r.outbox[r.outbox.length - 1].kind = "L1_BURN"; },
                        "outbox root",
                        /carries recipient/
                    ));
            });

            it("rejects return data the leaf's returnHash does not cover", () =>
                checkFails("CV-RESULT-1", (r) => { r.returnData = "05"; }, "return hash"));

            it("rejects an event, an outbox item or a result with a key the check did not verify", async () => {
                await checkFails("CV-RESULT-1", (r) => { r.events[0].name = "Transfer"; }, "receipt structure", /event 0 has unexpected key "name"/);
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].refund = "1"; }, "receipt structure", /outbox item 0 has unexpected key "refund"/);
                await checkFails("CV-RESULT-1", (r) => { r.decoded = {}; }, "receipt structure", /unexpected key "decoded"/);
                await checkFails("CV-RESULT-1", (r) => { delete r.sender; }, "receipt structure", /lacks sender/);
            });

            it("rejects events or outbox that are not lists, and an item that is not an object or lacks a key", async () => {
                await checkFails("CV-RESULT-1", (r) => { (r as { events: unknown }).events = "x"; }, "receipt structure", /events is not a list/);
                await checkFails("CV-RESULT-1", (r) => { (r as { outbox: unknown }).outbox = {}; }, "receipt structure", /outbox is not a list/);
                await checkFails("CV-RESULT-1", (r) => { (r.events as unknown[])[0] = null; }, "receipt structure", /event 0 is not an object/);
                await checkFails("CV-RESULT-1", (r) => { delete (r.events[0] as { data?: string }).data; }, "receipt structure", /event 0 lacks data/);
                await checkFails("CV-RESULT-1", (r) => { delete (r.outbox[0] as { payload?: string }).payload; }, "receipt structure", /outbox item 0 lacks payload/);
            });

            it("rejects topics that are not a list", () =>
                checkFails("CV-RESULT-1", (r) => { r.events[0].topics = ""; }, "receipt structure", /topics is not a list/));

            it("bounds a gateway outbox kind in the message", async () => {
                const kind = "x".repeat(5000);
                const error = await rejection(check("CV-RESULT-1", (r) => { r.outbox[0].kind = kind; }));
                expect(error.check).to.equal("outbox root");
                expect(error.message.length).to.be.lessThan(200);
            });

            it("escapes bidi controls in a gateway outbox kind", async () => {
                const error = await rejection(check("CV-RESULT-1", (r) => { r.outbox[0].kind = "\u202eL2"; }));
                expect(error.message).to.contain("\\u202e");
                expect(error.message).to.not.contain("\u202e");
            });

            it("compares a leaf's gasUsed as an exact u64", async () => {
                const max = 2n ** 64n - 1n;
                expect(await check("CV-RESULT-1", (r) => { r.receipt.gasUsed = max; }, { gasUsed: max })).to.equal(true);
                for (const claimed of [max - 1n, "18446744073709551615", 1000n, 1000]) {
                    await checkFails("CV-RESULT-1", (r) => { r.receipt.gasUsed = claimed; }, "receipt leaf", /gasUsed/, { gasUsed: max });
                }
                const wire = { receipt: { gasUsed: "18446744073709551615" } };
                expect((decodeU64s("zeno_getReceipt", wire) as { receipt: { gasUsed: bigint } }).receipt.gasUsed).to.equal(max);
                for (const bad of ["18446744073709551616", "01000", 1000]) {
                    expect(() => decodeU64s("zeno_getReceipt", { receipt: { gasUsed: bad } }), String(bad)).to.throw(GatewayVerificationError, /receipt\.gasUsed/);
                }
            });

            describe("an input u64 compared exactly", () => {
                const MAX = 2n ** 64n - 1n;
                const withU64 = (index: number, value: bigint) => {
                    const bytes = Uint8Array.from(Buffer.from(suiteInputs[index], "hex"));
                    new DataView(bytes.buffer).setBigUint64(65, value);
                    return bytes;
                };
                const sendFor = (index: number, value: bigint): SendBlock => {
                    if (index === 0) {
                        return sendOf("CallL2", [1, h0x(wanted[0].targetContract), value, h0x(wanted[0].payload)], assetStandard(wanted[0].depositAsset), 1n);
                    }
                    if (index === 1) {
                        return sendOf("Deposit", [1, h0x(wanted[1].targetContract), value], assetStandard(wanted[1].depositAsset), 2n);
                    }
                    return sendOf("BuyStorage", [1, h0x(wanted[2].contractId), value], ZNN_ZTS, 1n);
                };
                const field = (index: number) => (index === 2 ? "bytes" : "plasmaLimit");
                const verify = (index: number, value: bigint, claimed: unknown = value) => {
                    const encoded = withU64(index, value);
                    const built = builtBatch("CV-RESULT-1", { input: index, encoded, send: sendFor(index, value) });
                    built.receipt.input = {
                        ...wanted[index], sourceAccountBlockHash: hex(encoded.subarray(1, 33)), [field(index)]: claimed,
                    };
                    return withClient(built.extra, (client) => client.verifyReceipt(built.sendHash, built.receipt as never), built.source, built.sends);
                };
                for (const [index, name] of [[0, "CallL2 plasmaLimit"], [1, "Deposit plasmaLimit"], [2, "BuyStorage bytes"]] as const) {
                    it(`compares a ${name} as an exact u64`, async () => {
                        expect(await verify(index, MAX)).to.equal(true);
                        expect(await verify(index, 2n ** 53n + 1n)).to.equal(true);
                        for (const claimed of [MAX - 1n, Number(MAX), String(MAX)]) {
                            const error = await rejection(verify(index, MAX, claimed));
                            expect(error.check).to.equal("input");
                            expect(error.message).to.match(new RegExp(`"${field(index)}" differs`));
                        }
                    });
                }

            });

            it("rejects a leaf whose status is above 8", async () => {
                const error = await rejection(check("CV-RESULT-1", (r) => { r.receipt.status = null; }, { status: 9 }));
                expect(error.check).to.equal("receipt structure");
                expect(error.message).to.match(/receipt status 9 is not 0 to 8/);
            });

            it("rejects a null sidecar result as a structure failure", async () => {
                const { receipt, source, extra, sends } = builtBatch("CV-RESULT-1");
                (extra[0].response as { result: unknown }).result = null;
                const error = await rejection(withClient(extra, (client) => client.verifyReceipt(sendHash, receipt as never), source, sends));
                expect(error.check).to.equal("result structure");
                expect(error.message).to.match(/result is not an object/);
            });

            it("accepts the decoded input of the input kinds 0, 1 and 7 from its send", async () => {
                expect(vector("CV-INPUTROOT-1").inputs.slice(0, 3).map((x: Json) => x.kind)).to.deep.equal(["CallL2", "Deposit", "BuyStorage"]);
                for (const index of [0, 1, 2]) {
                    const tail = wanted[index];
                    const { receipt, source, extra, sends, sendHash: send } = builtBatch("CV-RESULT-1", { input: index });
                    expect(receipt.receipt.inputHash, `kind ${index} leaf`).to.equal(vector("CV-INPUTROOT-1").inputs[index].input_hash_hex);
                    receipt.input = { kind: tail.kind, inputKind: tail.inputKind, sourceAccountBlockHash: send, ...tail };
                    expect(await withClient(extra, (client) => client.verifyReceipt(send, receipt as never), source, sends), `kind ${index}`)
                        .to.equal(true);
                }
            });

            it("describes a deposit of amount 0 as zero32 and 0 whatever token standard the send names", async () => {
                const send = "10".repeat(32);
                const encoded = encodeInput(Hash.parse(send), {
                    kind: InputKind.CALL_L2, targetContract: Hash.parse("11".repeat(32)), plasmaLimit: 100n,
                    payload: Uint8Array.from(Buffer.from("63616c6c", "hex")),
                    depositAsset: zeroHash, depositAmount: 0n,
                });
                const call2 = (amount: bigint) => sendOf("CallL2", [1, h0x("11".repeat(32)), 100n, "0x63616c6c"], ZNN_ZTS, amount);
                const run = (amount: bigint) => {
                    const { receipt, source, extra, sends } = builtBatch("CV-RESULT-1", { encoded, send: call2(amount) });
                    receipt.input = null;
                    return withClient(extra, (client) => client.verifyReceipt(send, receipt as never), source, sends);
                };
                expect(await run(0n)).to.equal(true);
                const error = await rejection(run(1n));
                expect(error.check).to.equal("input hash");
            });

            it("rejects a decoded CallL2 input whose payload differs from the input bytes", () =>
                checkFails("CV-RESULT-1", (r) => { r.input.payload = "63616c6d"; }, "input", /payload/));

            it("rejects an outbox item that lacks a field its kind uses", async () => {
                const last = (r: Json) => r.outbox[r.outbox.length - 1];
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].targetContract = null; }, "outbox root", /lacks targetContract/);
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).recipient = null; }, "outbox root", /lacks recipient/);
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).assetId = null; }, "outbox root", /lacks assetId/);
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).amount = null; }, "outbox root", /lacks amount/);
            });

            it("rejects a recipient that is not the canonical address string", () =>
                checkFails("CV-RESULT-OUTBOX-1", (r) => {
                    const last = r.outbox[r.outbox.length - 1];
                    last.recipient = last.recipient.toUpperCase();
                }, "receipt structure", /canonical address/));

            it("rejects an amount given as a JSON number", () =>
                checkFails("CV-RESULT-OUTBOX-1", (r) => {
                    const last = r.outbox[r.outbox.length - 1];
                    last.amount = Number(last.amount);
                }, "receipt structure", /amount/));

            it("rejects an amount that is not a canonical decimal", async () => {
                const last = (r: Json) => r.outbox[r.outbox.length - 1];
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).amount = " " + last(r).amount; }, "receipt structure", /amount/);
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).amount = ""; }, "receipt structure", /amount/);
                await checkFails("CV-RESULT-OUTBOX-1", (r) => { last(r).amount = "0" + last(r).amount; }, "receipt structure", /amount/);
            });

            it("caps the error message for an amount above 2^256-1", async () => {
                const error = await rejection(check("CV-RESULT-OUTBOX-1", (r) => {
                    r.outbox[r.outbox.length - 1].amount = "9".repeat(500);
                }));
                expect(error.check).to.equal("receipt structure");
                expect(error.message.length).to.be.below(300);
            });

            it("rejects malformed hex and integers as a structure failure", async () => {
                await checkFails("CV-RESULT-1", (r) => { r.events[0].data += "zz"; }, "receipt structure", /data/);
                await checkFails("CV-RESULT-1", (r) => { r.events[0].data += "0"; }, "receipt structure", /data/);
                await checkFails("CV-RESULT-1", (r) => { r.events[0].data = r.events[0].data.toUpperCase() + "AB"; }, "receipt structure", /data/);
                await checkFails("CV-RESULT-1", (r) => { r.events[0].topics[0] = r.events[0].topics[0].slice(2); }, "receipt structure", /topic/);
                await checkFails("CV-RESULT-1", (r) => { r.events[0].contractId += "00"; }, "receipt structure", /contractId/);
                await checkFails("CV-RESULT-1", (r) => { r.events[0].eventIndex = -1; }, "receipt structure", /eventIndex/);
                await checkFails("CV-RESULT-1", (r) => { r.events[0].eventIndex = 0.5; }, "receipt structure", /eventIndex/);
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].inputIndex = "0"; }, "receipt structure", /inputIndex/);
                await checkFails("CV-RESULT-1", (r) => { r.outbox[0].payload += "0"; }, "receipt structure", /payload/);
            });

            it("rejects a domain, batch or input index that is not a non-negative integer", async () => {
                await checkFails("CV-RESULT-1", (r) => { r.globalInputIndex = -1; }, "receipt structure", /globalInputIndex/);
                await checkFails("CV-RESULT-1", (r) => { r.batchId = 9.5; }, "receipt structure", /batchId/);
                await checkFails("CV-RESULT-1", (r) => { r.domainId = "1"; }, "receipt structure", /domainId/);
            });

            it("rejects a receipt whose values, types or keys differ from the leaf's", async () => {
                await checkFails("CV-RESULT-1", (r) => { r.receipt.gasUsed = "1000"; }, "receipt leaf", /gasUsed/);
                await checkFails("CV-RESULT-1", (r) => { r.receipt.eventCount += 1; }, "receipt leaf", /eventCount/);
                await checkFails("CV-RESULT-1", (r) => { r.receipt.outboxCount += 1; }, "receipt leaf", /outboxCount/);
                await checkFails("CV-RESULT-1", (r) => { delete r.receipt.abortCode; }, "receipt leaf", /abortCode/);
                await checkFails("CV-RESULT-1", (r) => { r.receipt.extra = 1; }, "receipt leaf", /extra/);
            });

            it("accepts a send hash in upper case", async () => {
                const { receipt, source, extra, sends } = builtBatch("CV-RESULT-1");
                expect(await withClient(extra, (client) => client.verifyReceipt(sendHash.toUpperCase() as never, receipt as never), source, sends))
                    .to.equal(true);
            });

            it("rejects a sidecar that holds two receipts for the input", () =>
                checkFails("CV-RESULT-1", () => undefined, "receipt leaf", /2 receipts/, { twice: true }));

            it("rejects a leaf that names another batch", () =>
                checkFails("CV-RESULT-1", () => undefined, "receipt leaf", /names batch 8/, { leafBatch: 8n }));

            it("accepts a receipt that carries no decoded input", async () => {
                expect(await check("CV-RESULT-1", (r) => { r.input = null; })).to.equal(true);
            });

            it("rejects trailing bytes after the sidecar list", async () => {
                const { receipt, source, extra, sends } = builtBatch("CV-RESULT-1");
                const sidecar = extra[0].response as { result: Json };
                sidecar.result.sidecar += "00";
                const error = await rejection(withClient(extra, (client) => client.verifyReceipt(sendHash, receipt as never), source, sends));
                expect(error.check).to.equal("receipt structure");
                expect(error.message).to.match(/sidecar/);
            });

            describe("verifyReceipt of a ChunkedInputFinalize send", () => {
                const KIND8_JSON = {
                    kind: "ChunkedInputFinalize", inputKind: 8, sourceAccountBlockHash: "24".repeat(32), targetContract: "25".repeat(32),
                    plasmaLimit: 100n, payloadHash: "26".repeat(32), totalSize: 4096n,
                };

                /** Runs verifyReceipt against a hand-built kind-8 batch whose zeno_getReceiptProof reply carries `data`. */
                const run = async (
                    edit: (r: Json) => void = () => undefined, reply: unknown = undefined, data: Uint8Array = KIND8,
                    leaf: { encoded: Uint8Array; verifyAs: string } | null = null
                ) => {
                    const built = builtBatch("CV-RESULT-1", { encoded: leaf?.encoded ?? KIND8, send: FINALIZE_SEND });
                    if (leaf) {
                        built.receipt.sendHash = leaf.verifyAs;
                        built.sends = nodeOf({ [leaf.verifyAs]: FINALIZE_SEND });
                        built.sendHash = leaf.verifyAs;
                    }
                    built.receipt.input = { ...KIND8_JSON };
                    edit(built.receipt);
                    const proofReply: RecordedCall = {
                        name: "built zeno_getReceiptProof",
                        method: "zeno_getReceiptProof",
                        params: ["24".repeat(32)],
                        response: {
                            jsonrpc: "2.0", id: 1,
                            result: reply !== undefined ? reply : {
                                domainId: 1, batchId: "9", verified: true, tag: "latest", globalInputIndex: String(built.receipt.globalInputIndex),
                                receiptRoot: "00".repeat(32), inputData: hex(data), receipt: "", inclusionProof: "00000000", events: [],
                            },
                        },
                    };
                    return withReplay([...built.extra, proofReply], async (replay) => {
                        const client = await GatewayClient.connect(replay.url, { settlement: stand(built.source), sends: built.sends });
                        try {
                            const outcome: { value?: unknown; error?: unknown } = {};
                            try {
                                outcome.value = await client.verifyReceipt(built.sendHash, built.receipt as never);
                            } catch (error) {
                                outcome.error = error;
                            }
                            return { ...outcome, methods: replay.requests.map((q) => q.method) };
                        } finally {
                            client.close();
                        }
                    });
                };
                const fails = async (outcome: Awaited<ReturnType<typeof run>>, check: string, method = "zeno_getReceipt", detail?: RegExp) => {
                    expect(outcome.error, "expected an error").to.be.instanceOf(GatewayVerificationError);
                    const error = outcome.error as GatewayVerificationError;
                    expect(error.check).to.equal(check);
                    expect(error.method).to.equal(method);
                    if (detail) expect(error.message).to.match(detail);
                };

                it("accepts the input the gateway returns, reading the sidecar and then the proof", async () => {
                    const outcome = await run();
                    expect(outcome.error).to.equal(undefined);
                    expect(outcome.value).to.equal(true);
                    expect(outcome.methods).to.deep.equal(["zeno_getReceiptSidecar", "zeno_getReceiptProof"]);
                });

                it("compares a finalize's plasmaLimit and totalSize as exact u64s", async () => {
                    const withField = (offset: number, value: bigint) => {
                        const bytes = Uint8Array.from(KIND8);
                        new DataView(bytes.buffer).setBigUint64(offset, value);
                        return bytes;
                    };
                    const attempt = (offset: number, key: string, value: bigint, claimed: unknown = value) => {
                        const data = withField(offset, value);
                        return run((r) => { r.input[key] = claimed; }, undefined, data, { encoded: data, verifyAs: "24".repeat(32) });
                    };
                    const max = 2n ** 64n - 1n;
                    for (const [offset, key] of [[65, "plasmaLimit"], [105, "totalSize"]] as const) {
                        const ok = await attempt(offset, key, max);
                        expect(ok.error, key).to.equal(undefined);
                        expect(ok.value, key).to.equal(true);
                        for (const claimed of [max - 1n, Number(max), String(max)]) {
                            await fails(await attempt(offset, key, max, claimed), "input", "zeno_getReceipt", new RegExp(`"${key}" differs`));
                        }
                    }
                });

                it("accepts a receipt that carries no decoded input", async () => {
                    expect((await run((r) => { r.input = null; })).value).to.equal(true);
                });

                it("reads zeno_getReceiptProof for a pending receipt whose batch Settlement holds", async () => {
                    const outcome = await run((r) => { r.tag = "pending"; });
                    expect(outcome.value).to.equal(true);
                    expect(outcome.methods).to.deep.equal(["zeno_getReceiptSidecar", "zeno_getReceiptProof"]);
                });

                it("rejects input data that is not the finalize of this send and payload", async () => {
                    const bound = /is not the ChunkedInputFinalize of this send and payload/;
                    await fails(await run(undefined, undefined, flipByte(KIND8, 73)), "input hash", "zeno_getReceipt", bound);
                    await fails(await run(undefined, undefined, flipByte(KIND8, 1)), "input hash", "zeno_getReceipt", bound);
                    await fails(await run(undefined, undefined, flipByte(KIND8, 0, 0)), "input hash", "zeno_getReceipt", bound);
                });

                it("rejects another send's consistent finalize input committed in the leaf", async () => {
                    const other = flipByte(KIND8, 1, 0x27);
                    const outcome = await run(
                        (r) => { r.input = null; }, undefined, other, { encoded: other, verifyAs: "24".repeat(32) }
                    );
                    expect(outcome.value).to.equal(undefined);
                    await fails(outcome, "input hash", "zeno_getReceipt", /is not the ChunkedInputFinalize of this send and payload/);
                });

                it("rejects input data whose total_size is not the committed one", async () => {
                    await fails(await run(undefined, undefined, flipByte(KIND8, 112)), "input hash");
                });

                it("rejects a described input that differs from the committed one", async () => {
                    await fails(await run((r) => { r.input.totalSize = 4095n; }), "input");
                });

                it("rejects a null zeno_getReceiptProof result", async () => {
                    await fails(await run(undefined, null), "result structure", "zeno_getReceiptProof");
                });
            });

            describe("verifyReceiptProof built by hand", () => {
                const concatBytes = (...items: Uint8Array[]) => Uint8Array.from(Buffer.concat(items));
                const leafHash = (m: Uint8Array) => sha3(concatBytes(Uint8Array.of(0), m));
                const nodeHash = (l: Uint8Array, r: Uint8Array) => sha3(concatBytes(Uint8Array.of(1), l, r));
                /** The MerkleProof of elements[index], the odd last node promoted. */
                const proofOf = (elements: Uint8Array[], index: number): Uint8Array => {
                    let level = elements.map(leafHash);
                    let at = index;
                    const steps: Uint8Array[] = [];
                    while (level.length > 1) {
                        const sibling = at ^ 1;
                        if (sibling < level.length) steps.push(concatBytes(Uint8Array.of(at % 2 === 1 ? 0 : 1), level[sibling]));
                        const next: Uint8Array[] = [];
                        for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i]);
                        level = next;
                        at >>= 1;
                    }
                    const count = Buffer.alloc(4);
                    count.writeUInt32BE(steps.length);
                    return concatBytes(count, ...steps);
                };

                interface ProofInput {
                    data: Uint8Array;
                    send: SendBlock;
                    events: { eventIndex?: number; inputIndex?: bigint; topics?: number; data?: Uint8Array }[];
                    version?: number;
                    sendHash?: string;
                }
                const defaultInputs = (): ProofInput[] => [
                    { data: Uint8Array.from(Buffer.from(suiteInputs[0], "hex")), send: SUITE_SENDS[0], events: [{}, {}, {}] },
                    { data: Uint8Array.from(Buffer.from(suiteInputs[2], "hex")), send: SUITE_SENDS[2], events: [] },
                    { data: KIND8, send: FINALIZE_SEND, events: [{}] },
                ];
                const eventBytes = (n: number, j: number, over: ProofInput["events"][number]) =>
                    new ZenoWriter().bytes32(new Uint8Array(32).fill(0x31)).u64(over.inputIndex ?? BigInt(n)).u32(over.eventIndex ?? j)
                        .list(Array.from({ length: over.topics ?? 1 }, () => new Uint8Array(32).fill(0x32 + j)), (w, t) => w.bytes32(t))
                        .bytes(over.data ?? Uint8Array.of(n, j)).finish();
                const expectedEvent = (n: number, j: number) => ({
                    contractId: new Hash(Buffer.alloc(32, 0x31)), inputIndex: BigInt(n), eventIndex: j,
                    topics: [new Hash(Buffer.alloc(32, 0x32 + j))], data: Uint8Array.of(n, j),
                });

                /** Domain 1, batch 9, around `inputs`. The result is the zeno_getReceiptProof reply for input `own`. */
                const proofBatch = (o: { own?: number; inputs?: ProofInput[]; verified?: boolean; tag?: string; finalized?: boolean } = {}) => {
                    const inputs = o.inputs ?? defaultInputs();
                    const own = o.own ?? 0;
                    const events = inputs.map((inp, n) => inp.events.map((e, j) => eventBytes(n, j, e)));
                    const receipts = inputs.map((inp, n) =>
                        new ZenoWriter().u16(inp.version ?? 1).u64(BigInt(n)).bytes32(sha3(inp.data)).u64(9n).bytes32(ZERO).bytes32(ZERO)
                            .u8(ReceiptStatus.SUCCESS).u64(1000n).i32(0).bytes32(ZERO).bytes32(ZERO)
                            .bytes32(merkleRoot(events[n]).getBytes()).u32(events[n].length).bytes32(ZERO).u32(0).finish());
                    const receiptRoot = merkleRoot(receipts);
                    const sendHashes = inputs.map((inp) => inp.sendHash ?? hex(inp.data.subarray(1, 33)));
                    const sends = nodeOf(Object.fromEntries(inputs.map((inp, n) => [sendHashes[n], inp.send])));
                    const result: Json = {
                        domainId: 1, batchId: 9n, verified: o.verified ?? true, tag: o.tag ?? "latest", globalInputIndex: BigInt(own),
                        receiptRoot: receiptRoot.toString(), inputData: hex(inputs[own].data), receipt: hex(receipts[own]),
                        inclusionProof: hex(proofOf(receipts, own)),
                        events: events[own].map((e, j) => ({ event: hex(e), inclusionProof: hex(proofOf(events[own], j)) })),
                    };
                    const entry: SettlementBatchEntry = {
                        preStateRoot: zeroHash, postStateRoot: zeroHash, receiptRoot, outboxRoot: zeroHash, daHash: zeroHash,
                        finalizeAtHeight: o.finalized ? 0n : 2n ** 64n - 1n,
                    };
                    const source: BatchFn = async () => entry;
                    return { result, entry, source, sends, sendHash: sendHashes[own], sendHashes, inputs };
                };
                type Built = ReturnType<typeof proofBatch>;

                const prove = (b: Built, sendHash = b.sendHash, source: BatchFn | null = b.source, sends: SendSource | null = b.sends) =>
                    withClient([], (client) => client.verifyReceiptProof(sendHash, b.result as never), source, sends);
                const failsAs = async (promise: Promise<unknown>, check: string) => {
                    const error = await rejection(promise);
                    expect(error.check).to.equal(check);
                    expect(error.method).to.equal("zeno_getReceiptProof");
                    return error;
                };
                const plainError = async (promise: Promise<unknown>, detail: RegExp) => {
                    try {
                        await promise;
                    } catch (error) {
                        expect(error).to.be.instanceOf(Error);
                        expect(error).to.not.be.instanceOf(GatewayVerificationError);
                        expect((error as Error).message).to.match(detail);
                        return;
                    }
                    throw new Error("expected an Error");
                };
                const flipLast = (hexString: string) => flipHex(hexString, hexString.length / 2 - 1);

                it("builds proofs that fold to the Merkle root for 1 to 5 elements", () => {
                    for (let count = 1; count <= 5; count++) {
                        const elements = Array.from({ length: count }, (_, i) => Uint8Array.of(i, count));
                        for (let i = 0; i < count; i++) {
                            expect(sdkSettlement.outboxProofRoot(elements[i], proofOf(elements, i)).toString(), `${count}:${i}`)
                                .to.equal(merkleRoot(elements).toString());
                        }
                    }
                });

                it("accepts each input of a three-input batch", async () => {
                    for (const own of [0, 1, 2]) {
                        const b = proofBatch({ own });
                        const proven = await prove(b);
                        expect(proven, `input ${own}`).to.not.equal(null);
                        expect(proven!.receipt.inputIndex).to.equal(BigInt(own));
                        expect(proven!.receipt.batchId).to.equal(9n);
                        expect(hex(proven!.inputData)).to.equal(hex(b.inputs[own].data));
                        expect(proven!.events).to.deep.equal(b.inputs[own].events.map((_, j) => expectedEvent(own, j)));
                    }
                });

                it("accepts an event with five topics and 1 025 data bytes in a receipt proof", async () => {
                    const inputs = defaultInputs();
                    inputs[0].events = [{ topics: 5, data: new Uint8Array(1025) }];
                    const proven = await prove(proofBatch({ inputs }));
                    expect(proven!.events[0].topics).to.have.length(5);
                    expect(proven!.events[0].data).to.have.length(1025);
                });

                it("accepts a single-input batch, whose proof has no steps", async () => {
                    const b = proofBatch({ inputs: [defaultInputs()[1]] });
                    expect(b.result.inclusionProof).to.equal("00000000");
                    expect(await prove(b)).to.not.equal(null);
                });

                it("accepts a finalized result when the entry is finalized", async () => {
                    expect(await prove(proofBatch({ tag: "finalized", finalized: true }))).to.not.equal(null);
                });

                it("reports whether Settlement finalized the batch, whatever the result's tag", async () => {
                    expect((await prove(proofBatch({ tag: "latest", finalized: false })))!.finalized).to.equal(false);
                    expect((await prove(proofBatch({ tag: "latest", finalized: true })))!.finalized).to.equal(true);
                    expect((await prove(proofBatch({ tag: "finalized", finalized: true })))!.finalized).to.equal(true);
                });

                it("verifies a pending or unverified result whose batch Settlement holds", async () => {
                    for (const o of [{ tag: "pending" }, { verified: false }]) {
                        const b = proofBatch(o);
                        expect(await prove(b), JSON.stringify(o)).to.not.equal(null);
                        const changed = proofBatch(o);
                        changed.result.receipt = flipLast(changed.result.receipt);
                        await failsAs(prove(changed), "receipt proof");
                    }
                });

                it("returns null for a pending or unverified result whose batch Settlement does not hold", async () => {
                    for (const o of [{ tag: "pending" }, { verified: false }]) {
                        const b = proofBatch(o);
                        const roots = counting(async () => null);
                        const node = counting(b.sends);
                        expect(await prove(b, b.sendHash, roots.source, node.source)).to.equal(null);
                        expect(roots.seen).to.deep.equal(["1"]);
                        expect(node.seen).to.deep.equal([b.sendHash]);
                    }
                });

                it("throws Error without a settlement source, without a send source and without a block for the send", async () => {
                    const b = proofBatch();
                    await plainError(prove(b, b.sendHash, null), /needs a settlement source/);
                    await plainError(prove(b, b.sendHash, b.source, null), /needs a send source/);
                    await plainError(prove(b, b.sendHash, b.source, nodeOf({})), /no account block/);
                });

                it("compares the event count before it reads any event", async () => {
                    const b = proofBatch();
                    b.result.events.push({});
                    const error = await failsAs(prove(b), "event proof");
                    expect(error.message).to.match(/the result holds 4 events/);
                });

                it("rejects a send whose call data names another domain", async () => {
                    const b = proofBatch();
                    const other = sendOf("CallL2", [2, h0x(wanted[0].targetContract), 100n, h0x(wanted[0].payload)], assetStandard(wanted[0].depositAsset), 1n);
                    await failsAs(prove(b, b.sendHash, b.source, nodeOf({ [b.sendHash]: other })), "domain binding");
                });

                it("rejects input data that is not the input of the send", async () => {
                    const finalize27 = sendOf("ChunkedInputFinalize", [1, "0x" + "27".repeat(32)], ZNN_ZTS, 1n);
                    const payload = proofBatch({ own: 0, inputs: [{ data: KIND8, send: finalize27, events: [] }] });
                    await failsAs(prove(payload), "send binding");

                    const b = proofBatch({ own: 1 });
                    await failsAs(prove(b, b.sendHashes[0]), "send binding");

                    const short = proofBatch({ inputs: [{ data: Uint8Array.of(0, 1, 2), send: SUITE_SENDS[2], events: [], sendHash: "aa".repeat(32) }] });
                    await failsAs(prove(short), "send binding");

                    const altered = defaultInputs()[1];
                    altered.data = flipByte(altered.data, altered.data.length - 1);
                    await failsAs(prove(proofBatch({ inputs: [altered] })), "send binding");
                });

                it("rejects a receipt that does not fold to the receiptRoot", async () => {
                    const flipped = proofBatch();
                    flipped.result.inclusionProof = flipLast(flipped.result.inclusionProof);
                    await failsAs(prove(flipped), "receipt proof");

                    const other = proofBatch();
                    other.result.inclusionProof = hex(proofOf(Array.from({ length: 3 }, (_, i) => Uint8Array.of(i)), 1));
                    await failsAs(prove(other), "receipt proof");

                    const deep = proofBatch();
                    deep.result.inclusionProof = "00000021" + ("00" + "00".repeat(32)).repeat(33);
                    await failsAs(prove(deep), "receipt proof");
                });

                it("rejects a batch whose receiptRoot Settlement does not hold", async () => {
                    const b = proofBatch();
                    await failsAs(prove(b, b.sendHash, async () => ({ ...b.entry, receiptRoot: Hash.parse("ab".repeat(32)) })), "batch root");
                    expect(await prove(b, b.sendHash, async () => null)).to.equal(null);
                });

                it("reports an unfinalized entry for a finalized result", async () => {
                    const proven = await prove(proofBatch({ tag: "finalized", finalized: false }));
                    expect(proven!.finalized).to.equal(false);
                });

                it("rejects a receipt that names another batch or input index", async () => {
                    const index = proofBatch();
                    index.result.globalInputIndex += 1n;
                    await failsAs(prove(index), "receipt leaf");

                    const batch = proofBatch();
                    batch.result.batchId = 8n;
                    await failsAs(prove(batch), "receipt leaf");
                });

                it("rejects input data that does not hash to the receipt's inputHash", async () => {
                    const b = proofBatch();
                    b.result.inputData = flipLast(b.result.inputData);
                    await failsAs(prove(b), "input hash");
                });

                it("rejects events that are not the receipt's", async () => {
                    const dropped = proofBatch();
                    dropped.result.events.pop();
                    await failsAs(prove(dropped), "event proof");

                    const bytes = proofBatch();
                    bytes.result.events[0].event = flipHex(bytes.result.events[0].event, 0);
                    await failsAs(prove(bytes), "event proof");

                    const proof = proofBatch();
                    proof.result.events[0].inclusionProof = flipLast(proof.result.events[0].inclusionProof);
                    await failsAs(prove(proof), "event proof");

                    const index = defaultInputs();
                    index[0].events = [{ eventIndex: 5 }, {}, {}];
                    await failsAs(prove(proofBatch({ inputs: index })), "event proof");

                    const input = defaultInputs();
                    input[0].events = [{ inputIndex: 7n }, {}, {}];
                    await failsAs(prove(proofBatch({ inputs: input })), "event proof");
                });

                it("rejects a result with an unexpected structure", async () => {
                    const edits: [string, (r: Json) => void][] = [
                        ["extra key", (r) => { r.extra = 1; }],
                        ["missing key", (r) => { delete r.inputData; }],
                        ["upper-case hex", (r) => { r.receipt = r.receipt.toUpperCase(); }],
                        ["event item extra key", (r) => { r.events[0].extra = 1; }],
                        ["negative index", (r) => { r.globalInputIndex = -1; }],
                        ["bad tag", (r) => { r.tag = "soon"; }],
                        ["verified not a boolean", (r) => { r.verified = "yes"; }],
                    ];
                    for (const [name, edit] of edits) {
                        const b = proofBatch();
                        edit(b.result);
                        await failsAs(prove(b), "result structure").catch((error) => { throw new Error(`${name}: ${error.message}`); });
                    }
                    const b = proofBatch();
                    await failsAs(withClient([], (client) => client.verifyReceiptProof(b.sendHash, null as never), b.source, b.sends), "result structure");
                    const version = defaultInputs();
                    version[0].version = 2;
                    await failsAs(prove(proofBatch({ inputs: version })), "result structure");
                });

                it("reads Settlement once, for the result's domain, and accepts an upper-case send hash", async () => {
                    const data = Uint8Array.from(KIND8);
                    data.fill(0xab, 1, 33);
                    const b = proofBatch({ inputs: [{ data, send: FINALIZE_SEND, events: [] }] });
                    expect(b.sendHash).to.equal("ab".repeat(32));
                    const roots = counting(b.source);
                    const proven = await prove(b, b.sendHash.toUpperCase(), roots.source);
                    expect(proven).to.not.equal(null);
                    expect(roots.seen).to.deep.equal(["1"]);
                });

                it("fails the domain binding and the receipt proof before it reads Settlement", async () => {
                    const domain = proofBatch();
                    const other = sendOf("CallL2", [2, h0x(wanted[0].targetContract), 100n, h0x(wanted[0].payload)], assetStandard(wanted[0].depositAsset), 1n);
                    const domainRoots = counting(domain.source);
                    await failsAs(prove(domain, domain.sendHash, domainRoots.source, nodeOf({ [domain.sendHash]: other })), "domain binding");
                    expect(domainRoots.seen).to.deep.equal([]);

                    const folded = proofBatch();
                    folded.result.inclusionProof = flipLast(folded.result.inclusionProof);
                    const foldedRoots = counting(folded.source);
                    await failsAs(prove(folded, folded.sendHash, foldedRoots.source), "receipt proof");
                    expect(foldedRoots.seen).to.deep.equal([]);
                });

                it("rejects a send that is not an input send to Settlement, a selector Settlement does not define included", async () => {
                    const b = proofBatch();
                    const good = SUITE_SENDS[0];
                    const unknownSelector = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, ...new Uint8Array(32)]);
                    const blocks: [string, SendBlock, RegExp][] = [
                        ["a send to another contract", { ...good, toAddress: PLASMA_ADDRESS }, /not a send to Settlement/],
                        ["a Settlement method that is not an input method", sendOf("SubmitBatch", ["0x00"]), /not an input method/],
                        ["empty call data", { ...good, data: new Uint8Array(0) }, /does not decode/],
                        ["truncated call data", { ...good, data: good.data.subarray(0, good.data.length - 1) }, /does not decode/],
                        ["a selector Settlement does not define", { ...good, data: unknownSelector }, /does not decode/],
                    ];
                    for (const [name, block, detail] of blocks) {
                        const error = await failsAs(prove(b, b.sendHash, b.source, nodeOf({ [b.sendHash]: block })), "send block")
                            .catch((e) => { throw new Error(`${name}: ${e.message}`); });
                        expect(error.message, name).to.match(detail);
                    }
                });

                it("rejects a selector Settlement does not define in verifyReceipt before any gateway request", () => {
                    const built = builtBatch("CV-RESULT-1");
                    const unknownSend = { ...SUITE_SENDS[0], data: Uint8Array.from([0xde, 0xad, 0xbe, 0xef, ...new Uint8Array(32)]) };
                    built.receipt.tag = "pending";
                    return withReplay([], async (replay) => {
                        const client = await GatewayClient.connect(replay.url, { settlement: stand(built.source), sends: nodeOf({ [built.sendHash]: unknownSend }) });
                        try {
                            const error = await rejection(client.verifyReceipt(built.sendHash, built.receipt as never));
                            expect(error.check).to.equal("send block");
                            expect(error.method).to.equal("zeno_getReceipt");
                            expect(replay.requests.length).to.equal(0);
                        } finally {
                            client.close();
                        }
                    });
                });

                it("rejects a send hash that is not 32 bytes of hex before any read", async () => {
                    const b = proofBatch();
                    const node = counting(b.sends);
                    let thrown: unknown;
                    try {
                        await prove(b, b.sendHash.slice(1), b.source, node.source);
                    } catch (error) {
                        thrown = error;
                    }
                    expect(thrown).to.be.instanceOf(RangeError);
                    expect(node.seen).to.deep.equal([]);
                });
            });
        });
    });
});

describe("verifyReceiptProof of a recorded proof", () => {
    const zero = new Hash(Buffer.alloc(32));
    const entryFor = (receiptRoot: string, finalized: boolean): SettlementBatchEntry => ({
        preStateRoot: zero, postStateRoot: zero, receiptRoot: Hash.parse(receiptRoot), outboxRoot: zero, daHash: zero,
        finalizeAtHeight: finalized ? 0n : 2n ** 64n - 1n,
    });
    const prove = (proof: Json, source: BatchFn, sends: SendSource) =>
        withClient([], (client) => client.verifyReceiptProof(SEND, proof as never), source, sends);

    it("accepts the recorded proof and decodes the receipt getReceipt returns", async () => {
        const proven = await prove(decoded(result("getReceiptProof")), settlement, recordedNode);
        expect(proven).to.not.equal(null);
        const want = result("getReceipt success").receipt as Json;
        const got = proven!.receipt;
        expect(got.inputIndex).to.equal(BigInt(want.inputIndex));
        expect(got.inputHash.toString()).to.equal(want.inputHash);
        expect(got.batchId).to.equal(BigInt(want.batchId));
        expect(got.contractId.toString()).to.equal(want.contractId);
        expect(got.codeHash.toString()).to.equal(want.codeHash);
        expect(Object.entries(ReceiptStatus).find(([, v]) => v === got.status)?.[0]).to.equal(want.status);
        expect(got.gasUsed).to.equal(BigInt(want.gasUsed));
        expect(got.abortCode).to.equal(want.abortCode);
        expect(got.stateDiffHash.toString()).to.equal(want.stateDiffHash);
        expect(got.returnHash.toString()).to.equal(want.returnHash);
        expect(got.eventRoot.toString()).to.equal(want.eventRoot);
        expect(got.eventCount).to.equal(want.eventCount);
        expect(got.outboxRoot.toString()).to.equal(want.outboxRoot);
        expect(got.outboxCount).to.equal(want.outboxCount);
    });

    it("rejects the recorded proof against an entry with another receiptRoot", async () => {
        const entry = entryOf(result("getBatch by id"));
        entry.receiptRoot = Hash.parse(flipHex(entry.receiptRoot.toString(), 0));
        const error = await rejection(prove(decoded(result("getReceiptProof")), async () => entry, recordedNode));
        expect(error.check).to.equal("batch root");
    });

    it("accepts the recorded proof with one event, against an entry built from its own receiptRoot", async () => {
        // The rig behind this recording is not in the others, so its
        // entry comes from its own root.
        const proof = decoded(result("getReceiptProof with event"));
        const entry = entryFor(proof.receiptRoot, proof.tag === "finalized");
        const data = Buffer.from(proof.inputData, "hex");
        const payloadLength = data.readUInt32BE(1 + 32 + 32 + 8 + 32 + 32);
        const send = sendOf("CallL2", [
            proof.domainId,
            "0x" + data.subarray(33, 65).toString("hex"),
            data.readBigUInt64BE(65),
            "0x" + data.subarray(137 + 4, 137 + 4 + payloadLength).toString("hex"),
        ], ZNN_ZTS, 0n);
        const proven = await prove(proof, async () => entry, nodeOf({ [SEND]: send }));
        expect(proven).to.not.equal(null);
        expect(proven!.events).to.have.length(1);
        expect(proven!.events[0].eventIndex).to.equal(0);
    });
});

describe("an answer bound to the request", () => {
    const PATHS = call("getProof").params[1] as string[];
    const STORAGE = call("read storage").params as [number, string, Record<string, unknown>];
    const READ_L = result("read contract");
    const READ_0 = result("read contract at batch 0");
    const PROOF_L = result("getProof");
    const PROOF_0: Json = { ...PROOF_L, batchId: "0", postStateRoot: READ_0.postStateRoot, proofs: [READ_0.proofs[0]] };
    const BATCH_L = result("getBatch latest");
    const BATCH_0 = result("getBatch by id");

    type Kind = "getProof" | "read" | "getBatch";
    const KINDS: Kind[] = ["getProof", "read", "getBatch"];
    const METHOD: Record<Kind, string> = { getProof: "zeno_getProof", read: "zeno_read", getBatch: "zeno_getBatch" };
    const asked = (kind: Kind, domain: number, tag?: string | bigint): unknown[] => {
        const extra = tag === undefined ? [] : [String(tag)];
        if (kind === "getProof") return [domain, PATHS, ...extra];
        if (kind === "read") return [domain, VIEW, PARAMS, ...extra];
        return [domain, ...extra];
    };
    const answerAt = (kind: Kind, batch: 0 | "latest"): Json =>
        clone({ getProof: [PROOF_0, PROOF_L], read: [READ_0, READ_L], getBatch: [BATCH_0, BATCH_L] }[kind][batch === 0 ? 0 : 1]);
    const served = (kind: Kind, domain: number, tag: string | bigint | undefined, answer: Json): RecordedCall => ({
        name: `${kind} served`,
        method: METHOD[kind],
        params: asked(kind, domain, tag),
        response: { jsonrpc: "2.0", id: 1, result: answer } as RecordedCall["response"],
    });
    const invoke = (kind: Kind, client: GatewayClient, domain: number, tag?: Parameters<GatewayClient["getBatch"]>[1]) => {
        if (kind === "getProof") return client.getProof(domain, PATHS, tag);
        if (kind === "read") return client.read(domain, VIEW, PARAMS, tag);
        return client.getBatch(domain, tag);
    };

    interface Run {
        replay: Replay;
        source: ReturnType<typeof standIn>;
    }
    /** Runs `use` against a client reading `source` for Settlement. */
    const run = <T>(extra: RecordedCall[], source: ReturnType<typeof standIn> | null, use: (client: GatewayClient, run: Run) => Promise<T>) =>
        withReplay(extra, async (replay) => {
            const client = await GatewayClient.connect(replay.url, { settlement: source ?? undefined, sends: recordedNode });
            try {
                return await use(client, { replay, source: source as ReturnType<typeof standIn> });
            } finally {
                client.close();
            }
        });
    const book = (entries: Record<string, ReturnType<typeof entryOf>>, options: { nextBatchId?: bigint; runtimeKind?: number | null } = {}) =>
        standIn(entries, options);
    const BOTH = () => book({ 0: entryOf(batches[0]), [String(LATEST)]: entryOf(batches[3]) });

    const failure = async (promise: Promise<unknown>, check: string) => {
        const error = await rejection(promise);
        expect(error.check).to.equal(check);
        return error;
    };

    for (const kind of KINDS) {
        describe(kind, () => {
            it("refuses an answer for another domain than the one asked", () =>
                run([served(kind, 9, LATEST, answerAt(kind, "latest"))], BOTH(), (client) =>
                    failure(invoke(kind, client, 9), "domain binding")));

            it("refuses another batch than the numeric tag", () =>
                run([served(kind, 1, LATEST, answerAt(kind, 0))], BOTH(), (client) =>
                    failure(invoke(kind, client, 1, LATEST), "batch binding")));

            it("sends latest as Settlement's newest batch id and refuses another batch", () =>
                run([served(kind, 1, LATEST, answerAt(kind, 0))], BOTH(), async (client, r) => {
                    await failure(invoke(kind, client, 1), "batch binding");
                    expect(r.replay.requests.at(-1)?.params.at(-1)).to.equal(LATEST.toString());
                }));

            it("throws NotFoundError before any request while Settlement holds no batch for latest", () =>
                run([], book({}, { nextBatchId: 0n }), async (client, r) => {
                    for (const tag of [undefined, "latest"] as const) {
                        const error: unknown = await invoke(kind, client, 1, tag).catch((e: unknown) => e);
                        expect(error).to.be.instanceOf(NotFoundError);
                        expect(error).to.include({ code: -32004, message: "Settlement holds no batch for domain 1 yet" });
                    }
                    expect(r.replay.requests).to.have.length(0);
                }));

            it("throws UnknownDomainError before any request for latest of a domain Settlement does not know", () =>
                run([], book({}, { nextBatchId: 0n, runtimeKind: null }), async (client, r) => {
                    for (const tag of [undefined, "latest"] as const) {
                        const error: unknown = await invoke(kind, client, 99, tag).catch((e: unknown) => e);
                        expect(error).to.be.instanceOf(UnknownDomainError);
                        expect(error).to.include({ code: -32001, message: "Settlement holds no record for domain 99" });
                    }
                    expect(r.replay.requests).to.have.length(0);
                    expect(r.source.reads).to.include("runtimeKind 99 @1");
                }));

            it("throws StaleAnswerError when the client is ahead on finalized", () =>
                run([served(kind, 1, "finalized", answerAt(kind, 0))], book({ 0: entryOf(batches[0], true), 1: entryOf(batches[3], true) }), async (client) => {
                    const error = await failure(invoke(kind, client, 1, "finalized"), "height lag");
                    expect(error).to.be.instanceOf(StaleAnswerError);
                    expect(error.message).to.match(/newest finalized/);
                }));

            it("throws StaleAnswerError when the client is behind on finalized", async () => {
                await run([served(kind, 1, "finalized", answerAt(kind, 0))], book({ 0: entryOf(batches[0]) }), async (client) => {
                    const error = await failure(invoke(kind, client, 1, "finalized"), "height lag");
                    expect(error).to.be.instanceOf(StaleAnswerError);
                });
                const ahead = answerAt(kind, 0);
                ahead.batchId = "1";
                await run([served(kind, 1, "finalized", ahead)], book({ 0: entryOf(batches[0], true) }), async (client) => {
                    const error = await failure(invoke(kind, client, 1, "finalized"), "height lag");
                    expect(error).to.be.instanceOf(StaleAnswerError);
                    expect(error.message).to.match(/holds no batch 1 yet/);
                });
            });

            it("accepts finalized when the entry is finalized and its successor is not", () =>
                run([served(kind, 1, "finalized", answerAt(kind, 0))], book({ 0: entryOf(batches[0], true), 1: entryOf(batches[3]) }), async (client) => {
                    const got = await invoke(kind, client, 1, "finalized");
                    expect(got.check.rootChecked).to.equal(true);
                }));

            it("throws StaleAnswerError for a pending answer older than Settlement's newest batch", () =>
                run([served(kind, 1, "pending", answerAt(kind, 0))], BOTH(), async (client) => {
                    const error = await failure(invoke(kind, client, 1, "pending"), "height lag");
                    expect(error).to.be.instanceOf(StaleAnswerError);
                }));

            it("returns a batch Settlement has not accepted unchecked, at pending and at a numeric tag", async () => {
                const next = LATEST + 1n;
                const beyond = answerAt(kind, "latest");
                beyond.batchId = next.toString();
                for (const tag of ["pending", next] as const) {
                    await run([served(kind, 1, tag, beyond)], BOTH(), async (client) => {
                        const got = await invoke(kind, client, 1, tag);
                        expect(got.check.rootChecked).to.equal(false);
                    });
                }
            });

            it("accepts a bigint tag", () =>
                run([], BOTH(), async (client) => {
                    const got = await invoke(kind, client, 1, LATEST);
                    expect(got.check.rootChecked).to.equal(true);
                }));

            it("reads Settlement at one height per answer", () =>
                run([served(kind, 1, "finalized", answerAt(kind, 0))], book({ 0: entryOf(batches[0], true), 1: entryOf(batches[3]) }), async (client, r) => {
                    await invoke(kind, client, 1, "finalized");
                    expect(r.source.reads.length).to.be.greaterThan(2);
                    expect(r.source.reads.every((x) => x.endsWith("@1"))).to.equal(true);
                    expect(r.source.reads.some((x) => x.startsWith("batch 1 0"))).to.equal(true);
                    expect(r.source.reads.some((x) => x.startsWith("batch 1 1"))).to.equal(true);
                }));

            it("reads Settlement for the requested domain", () =>
                run([served(kind, 9, LATEST, { ...answerAt(kind, "latest"), domainId: 1 })], BOTH(), async (client, r) => {
                    await failure(invoke(kind, client, 9), "domain binding");
                    expect(r.source.reads.filter((x) => x.startsWith("batch"))).to.deep.equal([]);
                    expect(r.source.reads.every((x) => /^(nextBatchId|runtimeKind) 9 /.test(x))).to.equal(true);
                }));

            it("reads no successor of the newest batch Settlement holds", () =>
                run([served(kind, 1, "finalized", answerAt(kind, 0))], book({ 0: entryOf(batches[0], true) }, { nextBatchId: 1n }), async (client, r) => {
                    await invoke(kind, client, 1, "finalized");
                    expect(r.source.reads.filter((x) => x.startsWith("batch "))).to.deep.equal(["batch 1 0 @1"]);
                }));

            it("throws StaleAnswerError for a pending answer one batch behind the newest", () => {
                const behind = answerAt(kind, "latest");
                behind.batchId = (LATEST - 1n).toString();
                const held = book({ 0: entryOf(batches[0]), [String(LATEST - 1n)]: entryOf(batches[3]), [String(LATEST)]: entryOf(batches[3]) });
                return run([served(kind, 1, "pending", behind)], held, async (client) => {
                    const error = await failure(invoke(kind, client, 1, "pending"), "height lag");
                    expect(error).to.be.instanceOf(StaleAnswerError);
                });
            });

            it("fails a forged answer for a batch Settlement holds as a verification failure, not a lag", async () => {
                const forged = (batchId: 0, tag: "finalized" | "pending") => {
                    const answer = answerAt(kind, batchId);
                    answer.postStateRoot = flipHex(answer.postStateRoot, 0);
                    return served(kind, 1, tag, answer);
                };
                const check = kind === "getBatch" ? "batch commitment" : "batch root";
                const cases: [string, "finalized" | "pending", ReturnType<typeof standIn>][] = [
                    ["the entry is not finalized", "finalized", book({ 0: entryOf(batches[0]) })],
                    ["the successor is finalized", "finalized", book({ 0: entryOf(batches[0], true), 1: entryOf(batches[3], true) })],
                    ["the answer is older than the newest batch", "pending", BOTH()],
                ];
                for (const [why, tag, source] of cases) {
                    await run([forged(0, tag)], source, async (client) => {
                        const error = await failure(invoke(kind, client, 1, tag), check);
                        expect(error, why).to.not.be.instanceOf(StaleAnswerError);
                    });
                }
            });

            it("refuses a domain id that is not a non-negative safe integer and a batch id that is not a canonical u64 string", async () => {
                const bad = { batchId: [1.5, -1, 3, "03", "-1", "18446744073709551616", null], domainId: [1.5, -1, 2 ** 60, "3", null] };
                for (const field of ["batchId", "domainId"] as const) {
                    for (const value of bad[field]) {
                        const answer = answerAt(kind, "latest");
                        answer[field] = value;
                        await run([served(kind, 1, LATEST, answer)], BOTH(), async (client, r) => {
                            await failure(invoke(kind, client, 1), "result structure");
                            expect(r.source.reads.filter((x) => x.startsWith("batch "))).to.deep.equal([]);
                        });
                    }
                }
            });
        });
    }

    it("asks Settlement for the runtime of each domain and again after an answer it drops", async () => {
        const kinds: Record<number, (number | null | Error)[]> = { 1: [null], 2: [1] };
        const seen: string[] = [];
        const source = BOTH();
        const reading = {
            ...source,
            runtimeKind: async (domain: number) => {
                seen.push(`runtimeKind ${domain}`);
                const next = kinds[domain].shift();
                return next === undefined ? 0 : next;
            },
        };
        await run([], reading as never, async (client, r) => {
            await failure(client.read(DOMAIN, VIEW, PARAMS), "path derivation");
            await failure(client.read(2, VIEW, PARAMS), "path derivation");
            expect(r.replay.requests.map((x) => x.method)).to.not.include("zeno_read");
            expect((await client.read(DOMAIN, VIEW, PARAMS)).check.rootChecked).to.equal(true);
            expect(seen).to.deep.equal(["runtimeKind 1", "runtimeKind 2", "runtimeKind 1"]);
        });
        const rejecting = { ...BOTH(), runtimeKind: (() => { let n = 0; return async () => { if (n++ === 0) throw new Error("node down"); return 0; }; })() };
        await run([call("read contract")], rejecting as never, async (client) => {
            const failed = await client.read(DOMAIN, VIEW, PARAMS).then(() => null, (error: Error) => error);
            expect(failed?.message).to.equal("node down");
            expect((await client.read(DOMAIN, VIEW, PARAMS)).check.rootChecked).to.equal(true);
        });
        const once: number[] = [];
        const cached = { ...BOTH(), runtimeKind: async (domain: number) => { once.push(domain); return domain === DOMAIN ? 0 : 1; } };
        await run([call("read contract"), call("read contract")], cached as never, async (client) => {
            await client.read(DOMAIN, VIEW, PARAMS);
            await client.read(DOMAIN, VIEW, PARAMS);
            await failure(client.read(2, VIEW, PARAMS), "path derivation");
        });
        expect(once).to.deep.equal([DOMAIN, 2]);
    });

    it("sends the requested paths in lower case and matches them against the answer", () => {
        const upper = PATHS.map((p) => p.toUpperCase().replace(/^0X/, "0x"));
        const asked: RecordedCall = { ...served("getProof", 1, LATEST, answerAt("getProof", "latest")), params: [1, upper, LATEST.toString()] };
        return run([asked], BOTH(), async (client) => {
            expect((await client.getProof(1, upper as never)).check.pathsChecked).to.equal(true);
        });
    });

    it("refuses a view other than the one asked", () =>
        run([tampered("read storage", (r) => { r.view = "contract"; })], BOTH(), (client) =>
            failure(client.read(...(STORAGE.slice(0, 3) as [number, string, Record<string, unknown>])), "view binding")));

    it("refuses an answer with no proofs for a view that needs them", async () => {
        await run([tampered("read contract", (r) => { r.proofs = []; r.result = { invented: true }; })], BOTH(), (client) =>
            failure(client.read(DOMAIN, VIEW, PARAMS), "paths"));
        await run([tampered("read storage", (r) => { r.proofs = []; r.result = { present: true, value: "00" }; })], BOTH(), (client) =>
            failure(client.read(...(STORAGE.slice(0, 3) as [number, string, Record<string, unknown>])), "paths"));
    });

    it("derives the paths from Settlement's runtime, not the gateway's chainInfo", () => {
        const other = { contractId: "11".repeat(32) };
        const asked11: RecordedCall = { ...call("read contract"), params: [DOMAIN, VIEW, other, LATEST.toString()] };
        const info: RecordedCall = tampered("chainInfo", (r) => { r.runtimeKind = "WASM2"; });
        return run([asked11, info], BOTH(), async (client, r) => {
            await failure(client.read(DOMAIN, VIEW, other), "paths");
            expect(r.replay.requests.map((x) => x.method)).to.not.include("zeno_chainInfo");
        });
    });

    it("fails before the request when Settlement names no registered runtime", async () => {
        for (const runtimeKind of [1, null]) {
            await run([], book({ 0: entryOf(batches[0]), [String(LATEST)]: entryOf(batches[3]) }, { runtimeKind }), async (client, r) => {
                await failure(client.read(DOMAIN, VIEW, PARAMS), "path derivation");
                expect(r.replay.requests.map((x) => x.method)).to.not.include("zeno_read");
            });
        }
    });

    it("fails before the request without Settlement when chainInfo names no registered runtime", () =>
        run([tampered("chainInfo", (r) => { r.runtimeKind = "WASM2"; })], null, async (client, r) => {
            await failure(client.read(DOMAIN, VIEW, PARAMS), "path derivation");
            expect(r.replay.requests.map((x) => x.method)).to.not.include("zeno_read");
        }));

    it("compares a getProof answer the gateway did not mark verified", () => {
        const answer = answerAt("getProof", 0);
        answer.batchId = LATEST.toString();
        answer.verified = false;
        return run([served("getProof", 1, LATEST, answer)], BOTH(), (client) => failure(client.getProof(DOMAIN, PATHS), "batch root"));
    });

    it("compares a getBatch answer the gateway did not mark verified", () => {
        const answer = answerAt("getBatch", "latest");
        answer.verified = false;
        answer.receiptRoot = flipHex(answer.receiptRoot, 2);
        return run([served("getBatch", 1, LATEST, answer)], BOTH(), (client) => failure(client.getBatch(1), "batch commitment"));
    });

});

describe("work bounded before it starts", () => {
    const STORAGE = call("read storage").params as [number, string, Record<string, unknown>];
    const [PROOF_DOMAIN, PROOF_PATHS] = call("getProof").params as [number, string[]];

    const manyProofs = (genuine: Json): Json[] => {
        const changed = { ...genuine, value: "00" };
        return [genuine, changed, ...Array.from({ length: 19_998 }, () => ({ ...genuine }))];
    };
    const failsOn = async (promise: Promise<unknown>, check: string, detail?: RegExp) => {
        const error = await rejection(promise);
        expect(error.check).to.equal(check);
        if (detail) expect(error.message).to.match(detail);
    };

    it("checks the proof count before it verifies any proof", async () => {
        // With the count check after proof verification the error
        // would be `inclusion proof`: the second value is wrong.
        await withClient([tampered("read storage", (r) => { r.proofs = manyProofs(r.proofs[0]); })], (client) =>
            failsOn(client.read(...STORAGE), "paths"));
        await withClient([tampered("getProof", (r) => { r.proofs = manyProofs(r.proofs[0]); })], (client) =>
            failsOn(client.getProof(PROOF_DOMAIN, PROOF_PATHS), "paths"));
    });

    it("refuses a proof or value string above its bound as a proof structure failure", async () => {
        await withClient([tampered("read contract", (r) => { r.proofs[0].proof = "00".repeat(8294); })], (client) =>
            failsOn(client.read(DOMAIN, VIEW, PARAMS), "proof structure", /16586/));
        await withClient([tampered("read contract", (r) => { r.proofs[0].value = "00".repeat(1_048_577); })], (client) =>
            failsOn(client.read(DOMAIN, VIEW, PARAMS), "proof structure", /2097152/));
    });

    describe("a receipt's sidecar", () => {
        const sidecarOf = (leaves: Uint8Array[]) => Buffer.from(new ZenoWriter().list(leaves, (w, l) => w.bytes(l)).finish()).toString("hex");
        const verifyWith = (sidecar: string) =>
            withClient([tampered("getReceiptSidecar", (x) => { x.sidecar = sidecar; })], (client) =>
                client.verifyReceipt(SEND, decoded(result("getReceipt success")) as never));
        const leaf = (length: number) => new Uint8Array(length);

        it("refuses 65 leaves, a count of 2^32 - 1, a leaf of 264 bytes and a string of 34 186 characters", async () => {
            // 65 leaves of 263 bytes hit the string bound first, so
            // the 65 leaves here are empty and reach the count bound.
            await failsOn(verifyWith(sidecarOf(Array.from({ length: 65 }, () => leaf(0)))), "receipt structure", /exceeds 64/);
            await failsOn(verifyWith(sidecarOf(Array.from({ length: 65 }, () => leaf(263)))), "receipt structure", /longer/);
            await failsOn(verifyWith("ffffffff"), "receipt structure", /exceeds 64/);
            await failsOn(verifyWith(sidecarOf([leaf(264)])), "receipt structure", /exceeds 263/);
            await failsOn(verifyWith("00".repeat(17_093)), "receipt structure", /longer/);
        });

        it("lets 64 leaves of 263 bytes, 34 184 characters, past the size and count bounds", async () => {
            const error = await rejection(verifyWith(sidecarOf(Array.from({ length: 64 }, () => leaf(263)))));
            expect(error.message).to.not.match(/longer|exceeds/);
        });

        it("holds only leaves of 263 bytes in the recording", () => {
            const bytes = Buffer.from(result("getReceiptSidecar").sidecar as string, "hex");
            const count = bytes.readUInt32BE(0);
            expect(bytes.length).to.equal(4 + count * (4 + 263));
            for (let i = 0; i < count; i++) expect(bytes.readUInt32BE(4 + i * 267)).to.equal(263);
        });
    });

    it("compares event and outbox counts before it encodes any element", async () => {
        await withClient([], (client) => {
            const r = decoded(result("getReceipt success"));
            r.events.push({});
            return failsOn(client.verifyReceipt(SEND, r as never), "event root", /the result holds/);
        });
        await withClient([], (client) => {
            const r = decoded(result("getReceipt success"));
            r.outbox.push({});
            return failsOn(client.verifyReceipt(SEND, r as never), "outbox root", /the result holds/);
        });
    });
});

describe("Settlement reads of a receipt", () => {
    const connected = async <T>(settlementSource: ReturnType<typeof standIn>, use: (client: GatewayClient) => Promise<T>) =>
        withReplay([], async (replay) => {
            const client = await GatewayClient.connect(replay.url, { settlement: settlementSource, sends: recordedNode });
            try {
                return await use(client);
            } finally {
                client.close();
            }
        });
    const receipt = (): Json => decoded(result("getReceipt success"));
    const batchReads = (source: ReturnType<typeof standIn>) => source.reads.filter((r) => r.startsWith("batch "));

    it("reads an unfinalized entry again and keeps a finalized one", async () => {
        const unfinalized = standIn({ 0: entryOf(batches[0]) });
        await connected(unfinalized, async (client) => {
            expect(await client.verifyReceipt(SEND, receipt() as never)).to.equal(true);
            expect(await client.verifyReceipt(SEND, receipt() as never)).to.equal(true);
        });
        expect(batchReads(unfinalized)).to.deep.equal(["batch 1 0 @1", "batch 1 0 @2"]);

        const finalized = standIn({ 0: entryOf(batches[0], true) });
        await connected(finalized, async (client) => {
            await client.verifyReceipt(SEND, receipt() as never);
            await client.verifyReceipt(SEND, receipt() as never);
        });
        expect(batchReads(finalized)).to.deep.equal(["batch 1 0 @1"]);
    });

    it("reads Settlement at one height per receipt", async () => {
        const source = standIn({ 0: entryOf(batches[0]) });
        await connected(source, async (client) => {
            await client.verifyReceipt(SEND, receipt() as never);
            await client.verifyReceiptProof(SEND, decoded(result("getReceiptProof")) as never);
        });
        expect(source.reads).to.deep.equal(["batch 1 0 @1", "batch 1 0 @2"]);
    });
});

async function withReplayClient<T>(extra: RecordedCall, use: (client: GatewayClient) => Promise<T>): Promise<T> {
    return withClient([extra], use);
}

describe("error messages that quote hostile input", () => {
    const HOSTILE = "‮" + "a".repeat(200);
    const bounded = (error: Error) => {
        expect(error.message).to.not.include("‮");
        expect(error.message).to.not.include("a".repeat(100));
        expect(error.message.length).to.be.below(300);
    };

    it("refuses a send hash that is not 32 bytes of hex before any request", () =>
        withReplay([], async (replay) => {
            const client = await GatewayClient.connect(replay.url, { settlement: stand(settlement) });
            try {
                const before = replay.requests.length;
                for (const hash of [HOSTILE, "04ee", "zz".repeat(32)]) {
                    let caught: unknown;
                    try {
                        await client.verifyReceipt(hash, decoded(result("getReceipt success")) as never);
                    } catch (error) {
                        caught = error;
                    }
                    expect(caught).to.be.instanceOf(RangeError);
                    bounded(caught as Error);
                }
                expect(replay.requests.length).to.equal(before);
            } finally {
                client.close();
            }
        }));

    it("refuses a hostile proof path without quoting it", () =>
        withClient([tampered("read contract", (r) => { r.proofs[0].path = HOSTILE; })], async (client) => {
            const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
            expect(error.check).to.equal("paths");
            expect(error.message).to.not.include(HOSTILE.slice(0, 20));
            bounded(error);
        }));

    it("escapes and caps a batch id that is not an integer", () =>
        withClient([tampered("read contract", (r) => { r.batchId = HOSTILE; })], async (client) => {
            const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
            expect(error.check).to.equal("result structure");
            expect(error.message).to.match(/batchId/);
            bounded(error);
        }));

    it("escapes and caps a batch id that is not an integer in a getProof", () =>
        withClient([{ ...tampered("getProof", (r) => { r.batchId = HOSTILE; }) }], async (client) => {
            const [domain, paths] = call("getProof").params as [number, string[]];
            const error = await rejection(client.getProof(domain, paths));
            expect(error.check).to.equal("result structure");
            bounded(error);
        }));

    it("escapes and caps a domain id that is not an integer", () =>
        withClient([tampered("getBatch latest", (r) => { r.domainId = HOSTILE; })], async (client) => {
            const error = await rejection(client.getBatch(1));
            expect(error.check).to.equal("result structure");
            bounded(error);
        }));

    it("escapes and caps a contract owner that is not an address", () => {
        const id = Hash.parse("11".repeat(32));
        const keys = [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5]].map((k) => smtKey(id, Uint8Array.from(k)));
        const ownerCaller = new Uint8Array(32).fill(7);
        const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
        const leaves = keys.map((key, i) => ({ path: key.toString(), value: i === 3 ? ownerCaller : null }));
        const read = {
            result: { codeHash: null, sourceCodeHash: null, upgradePolicy: null, ownerCaller: toHex(ownerCaller), quota: null, owner: HOSTILE, nativeAddress: null },
        } as unknown as ReadResult;
        let caught: unknown;
        try {
            wasmPathDerivation.verifyView("contract", { contractId: id.toString() }, read, leaves);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(GatewayVerificationError);
        expect((caught as GatewayVerificationError).check).to.equal("path derivation");
        expect((caught as Error).message).to.include("the owner is not an address");
        bounded(caught as Error);
    });

    it("escapes and caps a code hash of the contract result", () =>
        withClient([tampered("read contract", (r) => { r.result.codeHash = HOSTILE; })], async (client) => {
            const error = await rejection(client.read(DOMAIN, VIEW, PARAMS));
            expect(error.check).to.equal("path derivation");
            bounded(error);
        }));

    describe("a value shaped like an array-like object", () => {
        const HUGE = { length: 500_000_000 };
        const quickly = async (promise: Promise<unknown>) => {
            const started = Date.now();
            const error = await rejection(promise);
            expect(Date.now() - started).to.be.below(2000);
            return error;
        };

        it("refuses a proof that is not a hex string before allocating", () =>
            withClient([tampered("read contract", (r) => { r.proofs[0].proof = HUGE; })], async (client) => {
                const error = await quickly(client.read(DOMAIN, VIEW, PARAMS));
                expect(error.check).to.equal("proof structure");
            }));

        it("refuses a proven value that is not a hex string before allocating", () =>
            withClient([tampered("read contract", (r) => { r.proofs[0].value = HUGE; })], async (client) => {
                const error = await quickly(client.read(DOMAIN, VIEW, PARAMS));
                expect(error.check).to.equal("proof structure");
            }));

        it("refuses a module that is not a hex string before allocating", () => {
            const hostile: RecordedCall = {
                ...tampered("read module", (r) => { r.result.module = HUGE; }),
            };
            return withClient([hostile], async (client) => {
                const contracts = await client.contracts(1);
                const params = call("read module").params[2] as { sourceCodeHash: string };
                const error = await quickly(contracts.module(params.sourceCodeHash));
                expect(error.check).to.equal("module hash");
            });
        });
    });

    it("escapes and caps a batch id in a getBatch result", () =>
        withClient([tampered("getBatch latest", (r) => { r.batchId = HOSTILE; })], async (client) => {
            const error = await rejection(client.getBatch(1));
            bounded(error);
        }, async () => entryOf({ ...batches[3], receiptRoot: flipHex(batches[3].receiptRoot, 0) })));

    it("escapes and caps the message of a gateway error", () => {
        const mapped = mapGatewayError({ code: -32004, message: "‮" + "a".repeat(2_000) }, "zeno_getBundle") as NotFoundError;
        expect(mapped).to.be.instanceOf(NotFoundError);
        expect(mapped.message).to.not.include("‮");
        expect(mapped.message.length).to.be.at.most(512);
    });

    it("escapes and caps a source code hash that does not match", () => {
        const hostile: RecordedCall = {
            ...tampered("read module", () => undefined),
            params: [1, "module", { sourceCodeHash: HOSTILE }, LATEST.toString()],
        };
        return withClient([hostile], async (client) => {
            const contracts = await client.contracts(1);
            const error = await rejection(contracts.module(HOSTILE));
            expect(error.check).to.equal("module hash");
            bounded(error);
        });
    });
});

describe("finality from Settlement's record", () => {
    const proof = () => decoded(result("getReceiptProof"));
    const entryAt = (finalizeAtHeight: bigint): SettlementBatchEntry => ({
        ...entryOf(result("getBatch by id")), finalizeAtHeight,
    });
    const sourceAt = (height: number, entry: SettlementBatchEntry | Json) => ({
        height: async () => height,
        batch: async () => entry as SettlementBatchEntry,
        nextBatchId: async () => 1n,
        runtimeKind: async () => 0,
        processedOutbox: async () => false,
    });
    const withSource = <T>(source: ReturnType<typeof sourceAt>, use: (client: GatewayClient) => Promise<T>, extra: RecordedCall[] = []) =>
        withReplay(extra, async (replay) => {
            const client = await GatewayClient.connect(replay.url, { settlement: source, sends: recordedNode });
            try {
                return await use(client);
            } finally {
                client.close();
            }
        });

    it("derives finality from finalizeAtHeight at the read height", async () => {
        const seen: boolean[] = [];
        for (const height of [1, 2, 3]) {
            const proven = await withSource(sourceAt(height, entryAt(3n)), (client) => client.verifyReceiptProof(SEND, proof() as never));
            seen.push(proven!.finalized);
        }
        expect(seen).to.deep.equal([false, false, true]);
    });

    it("ignores a finality flag the source reports", async () => {
        const flagged = { ...entryOf(batches[3]), isFinalized: true };
        const flaggedReceipt = { ...entryOf(batches[0]), isFinalized: true };
        const [domain, view, params] = call("read storage").params as [number, string, Record<string, unknown>];
        const served = tampered("read storage", () => undefined);
        const finalizedCall: RecordedCall = { ...served, params: [domain, view, params, "finalized"] };
        await withSource(sourceAt(5, flagged), async (client) => {
            let thrown: unknown;
            try {
                await client.read(domain, view, params, "finalized");
            } catch (error) {
                thrown = error;
            }
            expect(thrown).to.be.instanceOf(StaleAnswerError);
        }, [finalizedCall]);
        const receipt = decoded(result("getReceipt success"));
        receipt.tag = "finalized";
        const verified = await withSource(sourceAt(5, flaggedReceipt), (client) => client.verifyReceipt(SEND, receipt as never));
        expect(verified).to.equal(false);
    });

    it("reports a receipt proof unfinalized when the gateway and the source both claim finality", async () => {
        const claimed = { ...entryAt(2n ** 64n - 1n), isFinalized: true };
        const body = proof();
        body.tag = "finalized";
        const proven = await withSource(sourceAt(5, claimed), (client) => client.verifyReceiptProof(SEND, body as never));
        expect(proven!.finalized).to.equal(false);
    });

    it("refuses an entry without finalizeAtHeight", async () => {
        const bad = { ...entryAt(0n), finalizeAtHeight: undefined };
        let thrown: unknown;
        try {
            await withSource(sourceAt(1, bad), (client) => client.verifyReceiptProof(SEND, proof() as never));
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(TypeError);
        expect((thrown as Error).message).to.match(/no finalizeAtHeight/);
    });
});

describe("a path proof's presence", () => {
    const paths = call("getProof").params[1] as string[];
    const getProof = (edit: (r: Json) => void) =>
        withClient([tampered("getProof", edit)], (client) => client.getProof(1, paths));
    const readStorage = (edit: (r: Json) => void) =>
        withClient([tampered("read storage", edit)], (client) => {
            const [domain, view, params] = call("read storage").params as [number, string, Record<string, unknown>];
            return client.read(domain, view, params);
        });

    it("refuses present given as a string or a number", async () => {
        for (const bad of ["false", 0, 1]) {
            expect((await rejection(getProof((r) => { r.proofs[0].present = bad; }))).check, String(bad)).to.equal("proof structure");
            expect((await rejection(readStorage((r) => { r.proofs[0].present = bad; }))).check, String(bad)).to.equal("proof structure");
        }
    });

    it("refuses a value beside an absence proof", async () => {
        const error = await rejection(readStorage((r) => { r.proofs[0].value = "deadbeef"; }));
        expect(error.check).to.equal("proof structure");
        expect(error.message).to.match(/value does not match present/);
    });

    it("refuses a null value beside an inclusion proof", async () => {
        const error = await rejection(getProof((r) => { r.proofs[0].value = null; }));
        expect(error.check).to.equal("proof structure");
    });

    it("returns the proven leaves from getProof", async () => {
        const answer = await withClient([], (client) => client.getProof(1, paths));
        const recorded = result("getProof");
        expect(body<ProofAnswer>(answer).proofs).to.deep.equal(recorded.proofs);
        expect(body(answer)).to.not.have.property("verified");
        expect(body<ProofAnswer>(answer).postStateRoot).to.equal(recorded.postStateRoot);
    });

    it("re-encodes getProof's hex in lower case", async () => {
        const answer = await withClient([tampered("getProof", (r) => {
            r.postStateRoot = r.postStateRoot.toUpperCase();
            r.proofs[0].value = r.proofs[0].value.toUpperCase();
            r.proofs[0].proof = r.proofs[0].proof.toUpperCase();
        })], (client) => client.getProof(1, paths));
        const recorded = result("getProof");
        expect(body<ProofAnswer>(answer).postStateRoot).to.equal(recorded.postStateRoot);
        expect(body<ProofAnswer>(answer).proofs).to.deep.equal(recorded.proofs);
    });
});

describe("u64 values compared exactly", () => {
    const max = 2n ** 64n - 1n;

    it("compares a contract's quota as an exact u64", () => {
        const id = Hash.parse("11".repeat(32));
        const keys = [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5]].map((k) => smtKey(id, Uint8Array.from(k)));
        const quota = (purchased: bigint, used: bigint) => {
            const value = new Uint8Array(16);
            new DataView(value.buffer).setBigUint64(0, purchased);
            new DataView(value.buffer).setBigUint64(8, used);
            return value;
        };
        const verify = (purchased: bigint, used: bigint, claimed: unknown) => {
            const leaves = keys.map((key, i) => ({
                path: key.toString(), value: i === 0 ? new Uint8Array(32).fill(3) : i === 4 ? quota(purchased, used) : null,
            }));
            const read = {
                result: {
                    codeHash: "03".repeat(32), sourceCodeHash: null, upgradePolicy: null, ownerCaller: null, owner: null, nativeAddress: null,
                    quota: claimed,
                },
            } as unknown as ReadResult;
            return wasmPathDerivation.verifyView("contract", { contractId: id.toString() }, read, leaves) as { quota: unknown };
        };
        expect(verify(max, max, { purchased: max, used: max }).quota).to.deep.equal({ purchased: max, used: max });
        expect(verify(2n ** 53n + 1n, 0n, { purchased: 2n ** 53n + 1n, used: 0n }).quota).to.deep.equal({ purchased: 2n ** 53n + 1n, used: 0n });
        for (const claimed of [
            { purchased: Number(max), used: Number(max) },
            { purchased: max - 1n, used: max },
            { purchased: max, used: max - 1n },
            { purchased: max },
            null,
        ]) {
            expect(() => verify(max, max, claimed), String(JSON.stringify(claimed, (_k, v) => (typeof v === "bigint" ? `${v}n` : v)))).to.throw(
                GatewayVerificationError, /quota is .*, the proven leaves give/
            );
        }
    });
});
