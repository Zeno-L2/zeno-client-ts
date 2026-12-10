import { expect } from "chai";
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { Address, ZNN_ZTS, settlement } from "znn-typescript-sdk";
import type { AddressInfo } from "node:net";
import { ContractsProfile, GatewayClient, GatewayVerificationError, ZenoWriter } from "../../src/index.js";
import type { ContractInterface } from "../../src/index.js";
import { body, entryOf, standIn } from "./settlement.js";
import type { StandIn } from "./settlement.js";
import { atBatch, call, startReplay, wire } from "./replay.js";
import type { RecordedCall } from "./replay.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const result = (name: string): Json => (call(name).response as { result: Json }).result;

/** The recorded call with its result edited. */
const tampered = (name: string, edit: (result: Json) => void): RecordedCall => {
    const source = call(name);
    const response = clone(source.response) as { result: Json };
    edit(response.result);
    return { ...source, name: `tampered ${name}`, response: response as RecordedCall["response"] };
};

/**
 * A client over the recorded gateway, with a Settlement source when
 * given.
 */
async function withClient<T>(
    extra: RecordedCall[],
    use: (client: GatewayClient) => Promise<T>,
    settlement?: StandIn
): Promise<T> {
    const replay = await startReplay(extra);
    const client = await GatewayClient.connect(replay.url, { settlement });
    try {
        return await use(client);
    } finally {
        client.close();
        await replay.close();
    }
}

async function rejection(promise: Promise<unknown>): Promise<GatewayVerificationError> {
    try {
        await promise;
    } catch (error) {
        expect(error).to.be.instanceOf(GatewayVerificationError);
        return error as GatewayVerificationError;
    }
    throw new Error("expected a GatewayVerificationError");
}

const read = (name: string) => call(name).params as [number, string, Record<string, unknown>];

describe("read views rebuilt from their proven leaves", () => {
    it("refuses a contract result with a native address", async () => {
        const [domain, view, params] = read("read contract");
        const error = await rejection(withClient(
            [tampered("read contract", (r) => { r.result.nativeAddress = "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f"; })],
            (client) => client.read(domain, view, params)
        ));
        expect(error.check).to.equal("path derivation");
        expect(error.message).to.match(/nativeAddress/);
    });

    it("refuses a contract or storage result with an extra key", async () => {
        for (const name of ["read contract", "read storage"]) {
            const [domain, view, params] = read(name);
            const error = await rejection(withClient(
                [tampered(name, (r) => { r.result.note = "x"; })],
                (client) => client.read(domain, view, params)
            ));
            expect(error.check, name).to.equal("path derivation");
            expect(error.message, name).to.match(/unexpected key/);
        }
    });

    it("refuses a contract result that lacks a key", async () => {
        const [domain, view, params] = read("read contract");
        const error = await rejection(withClient(
            [tampered("read contract", (r) => { delete r.result.quota; })],
            (client) => client.read(domain, view, params)
        ));
        expect(error.message).to.match(/lacks quota/);
    });

    it("returns the rebuilt object, not the gateway's", async () => {
        const [domain, view, params] = read("read contract");
        const reversed = tampered("read contract", (r) => {
            r.result = Object.fromEntries(Object.entries(r.result).reverse());
        });
        expect(Object.keys((reversed.response.result as Json).result)[0]).to.equal("nativeAddress");
        const answer = await withClient([reversed], (client) => client.read(domain, view, params));
        expect(Object.keys(body<Json>(answer).result as object)).to.deep.equal([
            "codeHash", "sourceCodeHash", "upgradePolicy", "owner", "ownerCaller", "quota", "nativeAddress",
        ]);
        expect(body<Json>(answer).unproven).to.equal(null);
    });

    it("rebuilds a storage result from its leaf", async () => {
        const [domain, view, params] = read("read storage");
        const answer = await withClient([], (client) => client.read(domain, view, params));
        expect(body<Json>(answer).result).to.deep.equal({ present: false, value: null });
    });

    it("returns an index view under unproven with no result", async () => {
        const [domain, view, params] = read("read contractsByDeployer");
        const answer = await withClient([], (client) => client.read(domain, view, params));
        expect(body<Json>(answer).result).to.equal(null);
        expect(wire(body<Json>(answer).unproven)).to.deep.equal(result("read contractsByDeployer").result);
        expect(answer.check.pathsChecked).to.equal(false);
    });

    it("returns a module's batch under unverified when the root is the gateway's", async () => {
        const [, , params] = read("read module");
        const module = await withClient([], async (client) => (await client.contracts(1)).module(params.sourceCodeHash as string));
        expect(Object.keys(module).sort()).to.deep.equal(["module", "sourceCodeHash", "unverified"]);
        expect((module as unknown as Json).unverified).to.deep.equal({ batchId: BigInt(result("read module").batchId) });
    });

    it("returns a module's batch at top level when Settlement confirmed the root", async () => {
        const [, , params] = read("read module");
        const recorded = result("read module");
        const entry = entryOf({ ...result("getBatch latest"), postStateRoot: recorded.postStateRoot });
        const source = standIn({ [recorded.batchId]: entry }, { nextBatchId: BigInt(recorded.batchId) + 1n });
        const module = await withClient([atBatch("read module")], async (client) =>
            (await client.contracts(1)).module(params.sourceCodeHash as string), source);
        expect(Object.keys(module).sort()).to.deep.equal(["batchId", "module", "sourceCodeHash"]);
    });

    it("returns a module without a verified flag", async () => {
        const [, , params] = read("read module");
        const module = await withClient([], async (client) => {
            const contracts = await client.contracts(1);
            return contracts.module(params.sourceCodeHash as string);
        });
        expect(module).to.not.have.property("verified");
    });
});

describe("getOutboxProof checked against the id asked for", () => {
    const NAMES = [0, 1, 2, 3].map((n) => `outbox getOutboxProof ${n}`);
    const idOf = (name: string) => call(name).params[0] as string;
    const holding = (finalized = false, options: { processed?: Set<string> } = {}) =>
        standIn({ 0: entryOf(result("outbox getBatch"), finalized) }, { nextBatchId: 1n, ...options });
    const check = (name: string, extra: RecordedCall[] = [], source: StandIn | null = holding()) =>
        withClient(extra, (client) => client.getOutboxProof(idOf(name)), source ?? undefined);

    it("accepts each recorded proof, with finality from Settlement", async () => {
        for (const name of NAMES) {
            const answer = await check(name);
            expect(answer.check, name).to.deep.equal({ rootChecked: true });
            expect(wire(body<Json>(answer).decoded), name).to.deep.equal(result(name).decoded);
            expect(body<Json>(answer).finalized, name).to.equal(false);
            expect(body<Json>(answer).processedOutbox, name).to.equal(false);
            const finalized = await check(name, [], holding(true));
            expect(body<Json>(finalized).finalized, name).to.equal(true);
        }
    });

    it("refuses another message's genuine proof", async () => {
        const [x, y] = NAMES;
        const swapped: RecordedCall = { ...call(x), response: call(y).response };
        const error = await rejection(check(x, [swapped]));
        expect(error.check).to.equal("outbox id");
    });

    it("refuses a decoded message the client does not decode", async () => {
        const [name] = NAMES;
        const error = await rejection(check(name, [tampered(name, (r) => { r.decoded.kind = "L1_WITHDRAWAL"; })]));
        expect(error.check).to.equal("outbox message");
    });

    it("reads processedOutbox from Settlement at the call's height", async () => {
        const [name] = NAMES;
        const source = holding();
        const answer = await check(name, [tampered(name, (r) => { r.processedOutbox = true; })], source);
        expect(body<Json>(answer).processedOutbox).to.equal(false);
        const reads = source.reads.filter((r) => r.startsWith("processedOutbox"));
        expect(reads).to.deep.equal([`processedOutbox ${idOf(name)} @1`]);
        const processed = holding(false, { processed: new Set([idOf(name)]) });
        expect(body<Json>(await check(name, [], processed)).processedOutbox).to.equal(true);
    });

    it("refuses a changed proof byte", async () => {
        const [name] = NAMES;
        const flip = (hex: string) => hex.slice(0, -2) + (hex.endsWith("00") ? "01" : "00");
        const error = await rejection(check(name, [tampered(name, (r) => { r.inclusionProof = flip(r.inclusionProof); })]));
        expect(error.check).to.equal("outbox proof");
    });

    it("refuses an entry with another outboxRoot", async () => {
        const [name] = NAMES;
        const other = { ...result("outbox getBatch"), outboxRoot: "11".repeat(32) };
        const error = await rejection(check(name, [], standIn({ 0: entryOf(other) }, { nextBatchId: 1n })));
        expect(error.check).to.equal("batch root");
    });

    it("returns the gateway's root fields under unverified without a Settlement source", async () => {
        const [name] = NAMES;
        const answer = await check(name, [], null);
        const recorded = result(name);
        expect(answer.check).to.deep.equal({ rootChecked: false });
        expect(Object.keys(answer).sort()).to.deep.equal(["check", "outboxId", "unverified"]);
        expect(answer.outboxId).to.equal(idOf(name));
        expect(wire((answer as unknown as Json).unverified)).to.deep.equal({
            domainId: recorded.domainId, batchId: recorded.batchId, outboxRoot: recorded.outboxRoot,
            message: recorded.message, inclusionProof: recorded.inclusionProof, decoded: recorded.decoded,
        });
    });

    it("carries a forged recipient and amount only under unverified without a checked root", async () => {
        // The id names domain, batch and indexes, not the content, so a
        // gateway that also sends a matching root can forge both.
        const withdrawal = Buffer.concat([
            Buffer.alloc(32, 0xc0), Buffer.from("0000000000000001", "hex"), Buffer.from("00000000", "hex"),
            Buffer.from([1]), Buffer.alloc(20, 7),
            Buffer.from(settlement.assetIdFromZts(ZNN_ZTS).getBytes()),
            Buffer.concat([Buffer.alloc(28), Buffer.from("075bcd15", "hex")]), Buffer.alloc(4),
        ]);
        const id = settlement.outboxId(1, 0n, 1n, 0).toString();
        const forged = settlement.outboxProofRoot(withdrawal, Buffer.from("00000000", "hex")).toString();
        const decoded = {
            outboxId: id, sourceContract: "c0".repeat(32), inputIndex: "1", outboxIndex: 0, kind: "L1_WITHDRAWAL",
            targetContract: null, recipient: Address.fromCore(Buffer.alloc(20, 7)).toString(), assetId: settlement.assetIdFromZts(ZNN_ZTS).toString(),
            amount: "123456789", payload: "",
        };
        const reply: RecordedCall = {
            name: "forged outbox proof",
            method: "zeno_getOutboxProof",
            params: [id],
            response: {
                jsonrpc: "2.0", id: 1,
                result: {
                    domainId: 1, batchId: "0", outboxId: id, outboxRoot: forged, message: withdrawal.toString("hex"),
                    inclusionProof: "00000000", decoded, processedOutbox: false,
                },
            },
        };
        const answer = await withClient([reply], (client) => client.getOutboxProof(id));
        expect(Object.keys(answer).sort()).to.deep.equal(["check", "outboxId", "unverified"]);
        const text = JSON.stringify({ ...answer, unverified: undefined });
        expect(text).to.not.contain(decoded.recipient);
        expect(text).to.not.contain(decoded.amount);
        expect((answer as unknown as Json).unverified.decoded.recipient).to.equal(decoded.recipient);
    });

    it("returns every field at top level when Settlement confirmed the root", async () => {
        const [name] = NAMES;
        const answer = await check(name);
        expect(answer).to.not.have.property("unverified");
        expect(Object.keys(answer).sort()).to.deep.equal([
            "batchId", "check", "decoded", "domainId", "finalized", "inclusionProof", "message", "outboxId", "outboxRoot", "processedOutbox",
        ]);
    });

    it("refuses an id that is not 64 hex characters before any request", async () => {
        const replay = await startReplay();
        const client = await GatewayClient.connect(replay.url);
        try {
            let thrown: unknown;
            try {
                await client.getOutboxProof("abc");
            } catch (error) {
                thrown = error;
            }
            expect(thrown).to.be.instanceOf(RangeError);
            expect(replay.requests).to.have.length(0);
        } finally {
            client.close();
            await replay.close();
        }
    });
});

describe("getOutboxProof of an L1 burn", () => {
    // The recorded gateway's outbox scenario emits no burn, so the
    // answer is built here from the execution vector CV-CUSTODY-7.
    const suite: { vectors: Json[] } = JSON.parse(
        readFileSync(new URL("../fixtures/execution-conformance-v1.json", import.meta.url), "utf8")
    );
    const v = suite.vectors.find((x) => x.id === "CV-CUSTODY-7") as Json;
    const BURN_ASSET = "00".repeat(22) + "0102030405060708090a";
    const inputIndex = BigInt(v.global_input_index);
    const message = Buffer.from(
        new ZenoWriter().bytes32(new Uint8Array(32).fill(0x33)).u64(inputIndex).u32(0).u8(2)
            .bytes32(Buffer.from(BURN_ASSET, "hex")).u256(300n).bytes(new Uint8Array()).finish()
    );
    const idAt = (index: number) => settlement.outboxId(1, BigInt(v.batch_id), inputIndex, index).toString();
    const proof = "00000000";

    const answerOf = (edit: (r: Json) => void = () => undefined, asked = idAt(0), outboxRoot = v.receipt.outbox_root): RecordedCall => {
        const decoded: Json = {
            outboxId: idAt(0), sourceContract: "33".repeat(32), inputIndex: inputIndex.toString(), outboxIndex: 0,
            kind: "L1_BURN", targetContract: null, recipient: null, assetId: BURN_ASSET, amount: "300", payload: "",
        };
        const reply: Json = {
            domainId: 1, batchId: String(v.batch_id), outboxId: idAt(0), outboxRoot, message: message.toString("hex"),
            inclusionProof: proof, decoded, processedOutbox: false,
        };
        edit(reply);
        return {
            name: "built burn outbox proof", method: "zeno_getOutboxProof", params: [asked],
            response: { jsonrpc: "2.0", id: 1, result: reply },
        };
    };
    const holding = (outboxRoot: string = v.receipt.outbox_root) => {
        const zero = "00".repeat(32);
        const entry = entryOf({ preStateRoot: zero, postStateRoot: zero, receiptRoot: zero, outboxRoot, daHash: zero });
        return standIn({ [v.batch_id]: entry }, { nextBatchId: BigInt(v.batch_id) + 1n });
    };
    const check = (reply: RecordedCall, source: StandIn = holding()) =>
        withClient([reply], (client) => client.getOutboxProof(reply.params[0] as string), source);
    const refused = async (reply: RecordedCall, name: string, source?: StandIn) =>
        expect((await rejection(check(reply, source))).check).to.equal(name);

    it("folds the burn to the vector's outboxRoot and returns it decoded", async () => {
        expect(settlement.outboxProofRoot(message, Buffer.from(proof, "hex")).toString()).to.equal(v.receipt.outbox_root);
        const answer = await check(answerOf());
        expect(answer.check).to.deep.equal({ rootChecked: true });
        expect(body<Json>(answer).decoded).to.deep.equal({
            outboxId: idAt(0), sourceContract: "33".repeat(32), inputIndex, outboxIndex: 0,
            kind: "L1_BURN", targetContract: null, recipient: null, assetId: BURN_ASSET, amount: "300", payload: "",
        });
    });

    it("refuses a decoded message that differs from the burn", async () => {
        await refused(answerOf((r) => { r.decoded.kind = "L1_WITHDRAWAL"; }), "outbox message");
        await refused(answerOf((r) => { r.decoded.recipient = Address.fromCore(Buffer.alloc(20, 7)).toString(); }), "outbox message");
        await refused(answerOf((r) => { r.decoded.amount = "301"; }), "outbox message");
        await refused(answerOf((r) => { r.decoded.assetId = null; }), "outbox message");
    });

    it("refuses the answer when another outbox index is asked for", () =>
        refused(answerOf(() => undefined, idAt(1)), "outbox id"));

    it("refuses a burn that carries a payload byte", async () => {
        const full = Buffer.concat([message.subarray(0, message.length - 4), Buffer.from("0000000100", "hex")]);
        const root = settlement.outboxProofRoot(full, Buffer.from(proof, "hex")).toString();
        const reply = answerOf((r) => { r.message = full.toString("hex"); r.outboxRoot = root; }, idAt(0), root);
        await refused(reply, "outbox message", holding(root));
    });

    it("refuses a message of an unknown kind and one over a non-canonical asset", async () => {
        const refusedBody = async (body: Buffer) => {
            const root = settlement.outboxProofRoot(body, Buffer.from(proof, "hex")).toString();
            const reply = answerOf((r) => { r.message = body.toString("hex"); r.outboxRoot = root; }, idAt(0), root);
            await refused(reply, "outbox message", holding(root));
        };
        for (const kind of [3, 255]) {
            const body = Buffer.from(message);
            body[44] = kind;
            await refusedBody(body);
        }
        const odd = Buffer.from(message);
        odd[45] = 1;
        await refusedBody(odd);
    });
});

describe("getBundle checked against the daHash asked for", () => {
    const daHash = call("getBundle").params[0] as string;
    const fetch = (extra: RecordedCall[] = []) => withClient(extra, (client) => client.getBundle(daHash));

    it("accepts the recorded bundle with no unverified key", async () => {
        const answer = await fetch();
        expect(answer.check).to.deep.equal({ hashChecked: true });
        expect(answer).to.not.have.property("unverified");
        expect(answer.bundle).to.equal(result("getBundle").bundle);
        expect(answer.unproven).to.deep.equal({ domainId: result("getBundle").domainId, batchId: BigInt(result("getBundle").batchId) });
    });

    it("refuses a changed byte or another daHash", async () => {
        const changed = tampered("getBundle", (r) => { r.bundle = "ff" + r.bundle.slice(2); });
        expect((await rejection(fetch([changed]))).check).to.equal("bundle hash");
        const other = tampered("getBundle", (r) => { r.daHash = "22".repeat(32); });
        expect((await rejection(fetch([other]))).check).to.equal("bundle hash");
    });
});

describe("getBatch with and without Settlement's entry", () => {
    const batch = () => result("getBatch by id");
    const held = () => standIn({ 0: entryOf(batch()) }, { nextBatchId: 1n });

    it("returns the commitments at top level and the rest under unproven", async () => {
        const answer = await withClient([], (client) => client.getBatch(1, 0), held());
        expect(answer.check).to.deep.equal({ rootChecked: true });
        const proven = answer as unknown as Json;
        for (const field of ["preStateRoot", "postStateRoot", "receiptRoot", "outboxRoot", "daHash"]) {
            expect(proven[field], field).to.equal(batch()[field]);
        }
        expect(wire(proven.unproven)).to.deep.equal({
            firstInputSeq: batch().firstInputSeq, lastInputSeq: batch().lastInputSeq, inputs: batch().inputs,
        });
        for (const key of ["verified", "inputs", "firstInputSeq", "lastInputSeq", "unverified"]) {
            expect(proven, key).to.not.have.property(key);
        }
    });

    it("returns the commitments in lower case", async () => {
        const upper = tampered("getBatch by id", (r) => {
            for (const field of ["preStateRoot", "postStateRoot", "receiptRoot", "outboxRoot", "daHash"]) r[field] = r[field].toUpperCase();
        });
        const answer = await withClient([upper], (client) => client.getBatch(1, 0), held()) as unknown as Json;
        expect(answer.receiptRoot).to.equal(batch().receiptRoot);
        expect(answer.daHash).to.equal(batch().daHash);
    });

    it("returns the gateway's word alone for a batch Settlement does not hold", async () => {
        const invented: RecordedCall = {
            ...call("getBatch by id"),
            name: "invented batch",
            params: [1, "77"],
            response: { jsonrpc: "2.0", id: 1, result: { ...batch(), batchId: "77" } },
        };
        const answer = await withClient([invented], (client) => client.getBatch(1, 77), standIn({ 0: entryOf(batch()) }, { nextBatchId: 4n }));
        expect(Object.keys(answer).sort()).to.deep.equal(["check", "unverified"]);
        expect(answer.check).to.deep.equal({ rootChecked: false });
    });

    it("returns the gateway's word alone without a Settlement source", async () => {
        const answer = await withClient([], (client) => client.getBatch(1));
        expect(Object.keys(answer).sort()).to.deep.equal(["check", "unverified"]);
        expect(wire((answer as { unverified: unknown }).unverified)).to.deep.equal(result("getBatch latest"));
    });
});

describe("list answers checked against the filter", () => {
    const inputs = call("getInputs by contract").params[0] as { domainId: number; contractId: string };
    const page = result("getInputs by contract");
    const served = (name: string, params: unknown[], edit: (r: Json) => void): RecordedCall => {
        const response = clone(call(name).response) as { result: Json };
        edit(response.result);
        return { ...call(name), params, response: response as RecordedCall["response"] };
    };

    it("refuses items whose sender, kind or contract differ from the filter", async () => {
        expect(page.items.length).to.be.greaterThan(0);
        const sender = "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f";
        for (const [field, filter] of [
            ["sender", { ...inputs, sender }],
            ["inputKind", { ...inputs, inputKind: 99 }],
            ["contractId", { ...inputs, contractId: "00".repeat(32) }],
        ] as [string, Json][]) {
            const answer = served("getInputs by contract", [filter], () => undefined);
            const error = await rejection(withClient([{ ...answer, params: [filter] }], (client) => client.getInputs(filter as never)));
            expect(error.check, field).to.equal("filter");
            expect(error.message, field).to.contain(field);
        }
    });

    it("refuses an event for another contract or topic, and an outbox item for another recipient", async () => {
        const event = { contractId: "aa".repeat(32), inputIndex: "1", eventIndex: 0, topics: ["bb".repeat(32)], data: "", batchId: "0", verified: true };
        const eventsFor = (filter: Json) => ({
            ...call("getEvents"),
            params: [filter],
            response: { jsonrpc: "2.0", id: 1, result: { ...result("getEvents"), items: [event] } },
        }) as RecordedCall;
        let filter: Json = { domainId: 1, contractId: "cc".repeat(32) };
        expect((await rejection(withClient([eventsFor(filter)], (client) => client.getEvents(filter as never)))).check).to.equal("filter");
        filter = { domainId: 1, topics: ["cc".repeat(32)] };
        expect((await rejection(withClient([eventsFor(filter)], (client) => client.getEvents(filter as never)))).check).to.equal("filter");
        const matching: Json = { domainId: 1, topics: [null] };
        expect((await withClient([eventsFor(matching)], (client) => client.getEvents(matching as never))).unverified.items).to.have.length(1);
        const outbox = { outboxId: "dd".repeat(32), recipient: "z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp", batchId: "0", verified: true };
        const outboxFor = (f: Json) => ({
            ...call("getOutbox empty"),
            params: [f],
            response: { jsonrpc: "2.0", id: 1, result: { ...result("getOutbox empty"), items: [outbox] } },
        }) as RecordedCall;
        const wanted: Json = { domainId: 1, recipient: "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f" };
        expect((await rejection(withClient([outboxFor(wanted)], (client) => client.getOutbox(wanted as never)))).check).to.equal("filter");
    });

    it("refuses a page for another domain and an item below fromBatch", async () => {
        const otherDomain = served("getEvents", [{ domainId: 1 }], (r) => { r.domainId = 2; });
        expect((await rejection(withClient([otherDomain], (client) => client.getEvents({ domainId: 1 })))).check).to.equal("domain binding");
        const event = { contractId: "aa".repeat(32), inputIndex: "1", eventIndex: 0, topics: [], data: "", batchId: "1", verified: true };
        const low = served("getEvents", [{ domainId: 1, fromBatch: "5" }], (r) => { r.items = [event]; });
        expect((await rejection(withClient([low], (client) => client.getEvents({ domainId: 1, fromBatch: 5 })))).check).to.equal("filter");
    });
});

describe("unverified reads", () => {
    it("returns the recorded result under unverified and nothing else", async () => {
        const hash = call("getReceipt success").params[0] as string;
        const proofHash = call("getReceiptProof").params[0] as string;
        await withClient([], async (client) => {
            const cases: [string, Json][] = [
                ["chainInfo", (await client.chainInfo(1)) as unknown as Json],
                ["getHead", (await client.getHead(1)) as unknown as Json],
                ["getReceipt success", (await client.getReceipt(hash)) as unknown as Json],
                ["getReceiptProof", (await client.getReceiptProof(proofHash)) as unknown as Json],
            ];
            for (const [name, answer] of cases) {
                expect(Object.keys(answer), name).to.deep.equal(["unverified"]);
                expect(wire(answer.unverified), name).to.deep.equal(result(name));
            }
        });
    });

    it("returns getStateAt's state under unverified", async () => {
        const [domain, path] = call("getStateAt").params as [number, string];
        const answer = await withClient([], (client) => client.getStateAt(domain, path)) as unknown as Json;
        expect(Object.keys(answer)).to.deep.equal(["unverified"]);
        expect(answer.unverified.present).to.equal(result("getStateAt").present);
        expect(answer.unverified.state.present).to.equal(true);
    });

    it("refuses a result that is not an object", async () => {
        const hash = call("getReceipt success").params[0] as string;
        const bad = { ...call("getReceipt success"), response: { jsonrpc: "2.0", id: 1, result: [] } };
        expect((await rejection(withClient([bad], (client) => client.getReceipt(hash)))).check).to.equal("result structure");
        const nothing = { ...call("getHead"), response: { jsonrpc: "2.0", id: 1, result: null } };
        expect((await rejection(withClient([nothing], (client) => client.getHead(1)))).check).to.equal("result structure");
    });

    it("refuses interfaceEncodings that is not a list of strings", async () => {
        const bad = tampered("chainInfo", (r) => { r.profiles[0].interfaceEncodings = "zeno-selector-v1"; });
        const error = await rejection(withClient([bad], (client) => client.contracts(1)));
        expect(error.check).to.equal("result structure");
    });
});

describe("subscriptions deliver the gateway's word", () => {
    const serve = async (onSubscribe: (send: (result: unknown, id?: string) => void) => void, later: unknown[] = [{ domainId: 1, after: true }]) => {
        const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
        await new Promise((resolve) => wss.once("listening", resolve));
        const requests: Json[] = [];
        wss.on("connection", (socket) => {
            const send = (value: unknown, id = "sub-1") =>
                socket.send(JSON.stringify({ jsonrpc: "2.0", method: "zeno_subscription", params: { subscription: id, result: value } }));
            socket.on("message", (data) => {
                const request = JSON.parse(String(data));
                requests.push(request);
                if (request.method !== "zeno_subscribe") {
                    socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: true }));
                    return;
                }
                onSubscribe(send);
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: "sub-1" }));
                setTimeout(() => later.forEach((value) => send(value)), 30);
            });
        });
        return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, requests, close: () => new Promise((resolve) => wss.close(() => resolve(undefined))) };
    };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("delivers a head as unverified, an early one too, and sends the events tag as given", async () => {
        const server = await serve((send) => send({ domainId: 1, early: true }));
        const client = await GatewayClient.connect(server.url);
        const got: unknown[] = [];
        try {
            await client.subscribe("events", [{ domainId: 1 }, "pending"], (r) => got.push(r));
            await wait(80);
            expect(got).to.deep.equal([{ unverified: { domainId: 1, early: true } }, { unverified: { domainId: 1, after: true } }]);
            expect(server.requests[0].params).to.deep.equal(["events", { domainId: 1 }, "pending"]);
        } finally {
            client.close();
            await server.close();
        }
    });

    it("reports a result that is not a record to onError and keeps the socket open", async () => {
        const server = await serve(() => undefined, [null, [], 5, "x", { domainId: 1, after: true }]);
        const errors: Error[] = [];
        const client = await GatewayClient.connect(server.url, { onError: (e) => errors.push(e) });
        const got: unknown[] = [];
        try {
            await client.subscribe("heads", [1], (r) => got.push(r));
            await wait(100);
            expect(got).to.deep.equal([{ unverified: { domainId: 1, after: true } }]);
            expect(errors).to.have.length(4);
            for (const error of errors) {
                expect(error).to.be.instanceOf(GatewayVerificationError);
                expect((error as GatewayVerificationError).check).to.equal("result structure");
            }
        } finally {
            client.close();
            await server.close();
        }
    });

    it("drops a result that is not a record sent before subscribe resolves", async () => {
        const server = await serve((send) => send(null), []);
        const errors: Error[] = [];
        const client = await GatewayClient.connect(server.url, { onError: (e) => errors.push(e) });
        const got: unknown[] = [];
        try {
            await client.subscribe("heads", [1], (r) => got.push(r));
            await wait(50);
            expect(got).to.deep.equal([]);
            expect(errors).to.have.length(1);
        } finally {
            client.close();
            await server.close();
        }
    });
});

describe("hardening of the checked answers", () => {
    const FIELDS = ["preStateRoot", "postStateRoot", "receiptRoot", "outboxRoot", "daHash"];
    const served = (name: string, params: unknown[], edit: (r: Json) => void): RecordedCall => {
        const response = clone(call(name).response) as { result: Json };
        edit(response.result);
        return { ...call(name), params, response: response as RecordedCall["response"] };
    };
    const event = (batchId: string): Json => ({
        contractId: "aa".repeat(32), inputIndex: "1", eventIndex: 0, topics: ["bb".repeat(32)], data: "", batchId, verified: true,
    });

    it("returns every proven commitment of getBatch in lower case", async () => {
        const recorded = { ...result("getBatch by id"), ...Object.fromEntries(FIELDS.map((f, i) => [f, (0xa0 + i).toString(16).repeat(32)])) };
        const upper = tampered("getBatch by id", (r) => { for (const f of FIELDS) r[f] = recorded[f].toUpperCase(); });
        const answer = await withClient([upper], (client) => client.getBatch(1, 0), standIn({ 0: entryOf(recorded) }, { nextBatchId: 1n })) as unknown as Json;
        for (const f of FIELDS) expect(answer[f], f).to.equal(recorded[f]);
    });

    it("refuses a decoded outbox message with an extra key", async () => {
        const name = "outbox getOutboxProof 0";
        const id = call(name).params[0] as string;
        const extra = tampered(name, (r) => { r.decoded.note = "x"; });
        const error = await rejection(withClient([extra], (client) => client.getOutboxProof(id),
            standIn({ 0: entryOf(result("outbox getBatch")) }, { nextBatchId: 1n })));
        expect(error.check).to.equal("outbox message");
    });

    it("compares filter hex without case and refuses an item past toBatch", async () => {
        const upper: Json = { domainId: 1, contractId: "AA".repeat(32), topics: ["BB".repeat(32)] };
        const page = (filter: Json, batchId: string): RecordedCall => ({
            ...call("getEvents"), params: [filter],
            response: { jsonrpc: "2.0", id: 1, result: { ...result("getEvents"), items: [event(batchId)] } },
        });
        const kept = await withClient([page(upper, "0")], (client) => client.getEvents(upper as never));
        expect(kept.unverified.items).to.have.length(1);
        for (const toBatch of [3, 3n]) {
            const filter: Json = { domainId: 1, toBatch };
            const sent = { ...filter, toBatch: String(toBatch) };
            const stub = { ...page(sent, "5"), params: [sent] };
            const error = await rejection(withClient([stub], (client) => client.getEvents(filter as never)));
            expect(error.check, String(typeof toBatch)).to.equal("filter");
        }
    });

    it("refuses a page whose items are not a list or not records", async () => {
        for (const items of ["x", null, [null], ["x"], [[]]]) {
            const bad = served("getEvents", [{ domainId: 1 }], (r) => { r.items = items; });
            const error = await rejection(withClient([bad], (client) => client.getEvents({ domainId: 1 })));
            expect(error.check, JSON.stringify(items)).to.equal("result structure");
        }
    });

    it("returns a read's postStateRoot in lower case", async () => {
        const [domain, view, params] = read("read storage");
        const upper = tampered("read storage", (r) => { r.postStateRoot = r.postStateRoot.toUpperCase(); });
        const answer = await withClient([upper], (client) => client.read(domain, view, params));
        expect(body<Json>(answer).postStateRoot).to.equal(result("read storage").postStateRoot);
    });

    it("sends a bundle and an outbox id in lower case", async () => {
        const replay = await startReplay();
        const client = await GatewayClient.connect(replay.url);
        try {
            const daHash = call("getBundle").params[0] as string;
            await client.getBundle(daHash.toUpperCase());
            const id = call("outbox getOutboxProof 0").params[0] as string;
            await client.getOutboxProof(id.toUpperCase());
            const sent = replay.requests.filter((q) => q.method === "zeno_getBundle" || q.method === "zeno_getOutboxProof");
            expect(sent.map((q) => q.params)).to.deep.equal([[daHash], [id]]);
        } finally {
            client.close();
            await replay.close();
        }
    });

    it("refuses a non-record result from every method that returns a gateway answer", async () => {
        const [domain, view, params] = read("read storage");
        const proofId = call("outbox getOutboxProof 0").params[0] as string;
        const daHash = call("getBundle").params[0] as string;
        const sendHash = call("getReceipt success").params[0] as string;
        const [stateDomain, statePath] = call("getStateAt").params as [number, string];
        const [proofDomain, proofPaths] = call("getProof").params as [number, string[]];
        const methods: [string, (client: GatewayClient) => Promise<unknown>][] = [
            ["chainInfo", (c) => c.chainInfo(1)],
            ["getHead", (c) => c.getHead(1)],
            ["getBatch latest", (c) => c.getBatch(1)],
            ["getReceipt success", (c) => c.getReceipt(sendHash)],
            ["getReceiptProof", (c) => c.getReceiptProof(sendHash)],
            ["getReceiptSidecar", (c) => c.getReceiptSidecar(daHash)],
            ["getStateAt", (c) => c.getStateAt(stateDomain, statePath)],
            ["getProof", (c) => c.getProof(proofDomain, proofPaths)],
            ["getInputs by contract", (c) => c.getInputs(call("getInputs by contract").params[0] as never)],
            ["getEvents", (c) => c.getEvents({ domainId: 1 })],
            ["getOutbox empty", (c) => c.getOutbox({ domainId: 1 })],
            ["outbox getOutboxProof 0", (c) => c.getOutboxProof(proofId)],
            ["getBundle", (c) => c.getBundle(daHash)],
            ["read storage", (c) => c.read(domain, view, params)],
        ];
        for (const [name, use] of methods) {
            for (const bad of [null, [], "x", 7]) {
                const stub: RecordedCall = { ...call(name), response: { jsonrpc: "2.0", id: 1, result: bad } };
                let thrown: unknown;
                try {
                    await withClient([stub], use);
                } catch (error) {
                    thrown = error;
                }
                expect(thrown, `${name} ${JSON.stringify(bad)}`).to.be.instanceOf(GatewayVerificationError);
            }
        }
    });
});

describe("answers proven against a root", () => {
    const paths = call("getProof").params[1] as string[];
    const heldAt = (name: string, batch: string) => {
        const recorded = result(name);
        const entry = entryOf({ ...result(batch), postStateRoot: recorded.postStateRoot });
        return standIn({ [recorded.batchId]: entry }, { nextBatchId: BigInt(recorded.batchId) + 1n });
    };

    it("returns getProof under unverified when the root is the gateway's, and at top level when checked", async () => {
        const unchecked = await withClient([], (client) => client.getProof(1, paths));
        expect(Object.keys(unchecked).sort()).to.deep.equal(["check", "unverified"]);
        expect(unchecked.check).to.deep.equal({ proofs: 1, rootChecked: false, pathsChecked: true });
        expect((unchecked as unknown as Json).unverified.postStateRoot).to.equal(result("getProof").postStateRoot);

        const checked = await withClient([atBatch("getProof")], (client) => client.getProof(1, paths), heldAt("getProof", "getBatch latest"));
        expect(checked).to.not.have.property("unverified");
        expect(checked.check.rootChecked).to.equal(true);
        expect(body<Json>(checked).postStateRoot).to.equal(result("getProof").postStateRoot);
        expect(Object.keys(checked).sort()).to.deep.equal(["batchId", "check", "domainId", "postStateRoot", "proofs"]);
    });

    it("returns read under unverified when the root is the gateway's, and at top level when checked", async () => {
        const [domain, view, params] = read("read storage");
        const unchecked = await withClient([], (client) => client.read(domain, view, params));
        expect(Object.keys(unchecked).sort()).to.deep.equal(["check", "unverified"]);
        expect(unchecked.check.rootChecked).to.equal(false);
        expect((unchecked as unknown as Json).unverified.result).to.deep.equal({ present: false, value: null });

        const checked = await withClient([atBatch("read storage")], (client) => client.read(domain, view, params), heldAt("read storage", "getBatch latest"));
        expect(checked).to.not.have.property("unverified");
        expect(checked.check.rootChecked).to.equal(true);
        expect(Object.keys(checked).sort()).to.deep.equal(["batchId", "check", "domainId", "postStateRoot", "result", "unproven", "view"]);
    });
});

describe("binds an interface file to its contract", () => {
    const [, , params] = read("read contract");
    const contractId = params.contractId as string;
    const sourceCodeHash = result("read contract").result.sourceCodeHash as string;
    const file = (codeHash: string) => ({ code_hash: codeHash }) as ContractInterface;
    const held = () => {
        const recorded = result("read contract");
        const entry = entryOf({ ...result("getBatch latest"), postStateRoot: recorded.postStateRoot });
        return standIn({ [recorded.batchId]: entry }, { nextBatchId: BigInt(recorded.batchId) + 1n });
    };
    const check = (iface: ContractInterface, source: StandIn | undefined = held()) =>
        withClient([atBatch("read contract")], async (client) => (await client.contracts(1)).checkInterface(contractId, iface), source);

    it("accepts the contract's own source code hash", async () => {
        await check(file(sourceCodeHash));
        await check(file(sourceCodeHash.toUpperCase()));
    });

    it("refuses another hash", async () => {
        expect((await rejection(check(file("00".repeat(32))))).check).to.equal("interface binding");
    });

    it("refuses a client without a Settlement source", async () => {
        const error = await rejection(withClient([], async (client) => (await client.contracts(1)).checkInterface(contractId, file(sourceCodeHash))));
        expect(error.check).to.equal("interface binding");
    });

    it("refuses a view whose paths were not checked", async () => {
        const view = { ...result("read contract") };
        const gateway = {
            read: async () => ({
                domainId: 1, batchId: BigInt(view.batchId), postStateRoot: view.postStateRoot, view: "contract",
                result: view.result, unproven: null,
                check: { proofs: 5, rootChecked: true, pathsChecked: false },
            }),
        } as unknown as GatewayClient;
        const profile = new ContractsProfile(gateway, 1, { name: "contracts/1", features: {}, interfaceEncodings: [] });
        expect((await rejection(profile.checkInterface(contractId, file(sourceCodeHash)))).check).to.equal("interface binding");
    });

    it("refuses an absent contract", async () => {
        const [, , absent] = read("read contract absent");
        const recorded = result("read contract absent");
        const entry = entryOf({ ...result("getBatch latest"), postStateRoot: recorded.postStateRoot });
        const source = standIn({ [recorded.batchId]: entry }, { nextBatchId: BigInt(recorded.batchId) + 1n });
        const error = await rejection(withClient([atBatch("read contract absent")], async (client) =>
            (await client.contracts(1)).checkInterface(absent.contractId as string, file(sourceCodeHash)), source));
        expect(error.check).to.equal("interface binding");
        expect(error.message).to.match(/no contract at/);
    });
});
