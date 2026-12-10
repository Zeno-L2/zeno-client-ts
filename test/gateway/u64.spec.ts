import { expect } from "chai";
import type { Client } from "znn-typescript-sdk";
import { GatewayClient, GatewayVerificationError, NotFoundError, SimulationUnavailableError } from "../../src/index.js";
import type { NotificationSource } from "../../src/index.js";
import { decodeU64s } from "../../src/gateway/wire.js";
import { call, recorded, startReplay, syntheticError } from "./replay.js";
import type { RecordedCall } from "./replay.js";
import { entryOf, standIn } from "./settlement.js";
import type { StandIn } from "./settlement.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const MAX = 2n ** 64n - 1n;
const MAX_TEXT = "18446744073709551615";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const result = (name: string): Json => (call(name).response as { result: Json }).result;

/** The recorded call with its result edited, served at `params` when given. */
const tampered = (name: string, edit: (result: Json) => void, params?: unknown[]): RecordedCall => {
    const source = call(name);
    const response = clone(source.response) as { result: Json };
    edit(response.result);
    return { ...source, name: `tampered ${name}`, params: params ?? source.params, response: response as RecordedCall["response"] };
};

async function withClient<T>(extra: RecordedCall[], use: (client: GatewayClient, requests: { method: string; params: unknown[] }[]) => Promise<T>, settlement?: StandIn): Promise<T> {
    const replay = await startReplay(extra);
    const client = await GatewayClient.connect(replay.url, { settlement });
    try {
        return await use(client, replay.requests);
    } finally {
        client.close();
        await replay.close();
    }
}

async function rejection(promise: Promise<unknown>): Promise<GatewayVerificationError> {
    try {
        await promise;
    } catch (error) {
        expect(error, (error as Error).message).to.be.instanceOf(GatewayVerificationError);
        return error as GatewayVerificationError;
    }
    throw new Error("expected a GatewayVerificationError");
}

const decode = (value: unknown) => decodeU64s("zeno_getHead", value) as Json;

describe("decodeU64s", () => {
    it("turns each canonical decimal string under a u64 key into a bigint and leaves the rest", () => {
        const wire = {
            batchId: MAX_TEXT,
            latest: { lastInputSeq: "0" },
            events: [{ inputIndex: "7", eventIndex: 1, data: "0123" }],
            inconsistentAt: null,
            verified: true,
            hex: "0123",
        };
        const before = JSON.stringify(wire);
        const got = decode(wire);
        expect(got).to.deep.equal({
            batchId: MAX,
            latest: { lastInputSeq: 0n },
            events: [{ inputIndex: 7n, eventIndex: 1, data: "0123" }],
            inconsistentAt: null,
            verified: true,
            hex: "0123",
        });
        expect(JSON.stringify(wire)).to.equal(before);
    });

    it("refuses anything under a u64 key but a canonical decimal string or null", () => {
        for (const bad of [3, "03", "+3", "-1", "3e0", " 3", "", "18446744073709551616", "99999999999999999999999", true, {}, []]) {
            let thrown: unknown;
            try {
                decode({ latest: { batchId: bad } });
            } catch (error) {
                thrown = error;
            }
            expect(thrown, String(JSON.stringify(bad))).to.be.instanceOf(GatewayVerificationError);
            expect((thrown as GatewayVerificationError).check).to.equal("result structure");
            expect((thrown as GatewayVerificationError).message).to.contain("latest.batchId");
        }
    });

    it("accepts 0 and 2^64 - 1 and nothing between them is rounded", () => {
        expect(decode({ gasUsed: "0" }).gasUsed).to.equal(0n);
        expect(decode({ gasUsed: "9007199254740993" }).gasUsed).to.equal(9007199254740993n);
        expect(decode({ gasUsed: MAX_TEXT }).gasUsed).to.equal(MAX);
    });

    it("names the key and position of a failing value", () => {
        expect(() => decode({ events: [{ inputIndex: 1 }] })).to.throw(GatewayVerificationError, /events\[0\]\.inputIndex/);
        expect(() => decode({ receipt: { gasUsed: 1 } })).to.throw(GatewayVerificationError, /receipt\.gasUsed/);
    });

    it("decodes every u64 key and no other", () => {
        const keys = [
            "batchId", "firstInputSeq", "lastInputSeq", "inconsistentAt", "globalInputIndex", "inputIndex", "gasUsed",
            "momentumHeight", "momentumTime", "plasmaLimit", "totalSize", "bytes", "purchased", "used",
        ];
        for (const key of keys) expect(decode({ [key]: "5" })[key], key).to.equal(5n);
        for (const key of ["domainId", "eventIndex", "outboxIndex", "abortCode", "eventCount", "outboxCount", "count", "limit", "inputKind"]) {
            expect(decode({ [key]: 5 })[key], key).to.equal(5);
        }
    });

    it("returns a string, a boolean and null at top level unchanged", () => {
        expect(decodeU64s("zeno_subscribe", "sub-1")).to.equal("sub-1");
        expect(decodeU64s("zeno_unsubscribe", true)).to.equal(true);
        expect(decodeU64s("zeno_getHead", null)).to.equal(null);
    });

    it("fails a result nested 40 levels as a structure failure, not a RangeError", () => {
        let nested: unknown = { batchId: "1" };
        for (let i = 0; i < 40; i++) nested = { next: nested };
        let thrown: unknown;
        try {
            decode(nested);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(GatewayVerificationError);
        expect((thrown as GatewayVerificationError).check).to.equal("result structure");
        let shallow: unknown = { batchId: "1" };
        for (let i = 0; i < 30; i++) shallow = { next: shallow };
        expect(() => decode(shallow)).to.not.throw();
    });

    it("keeps an own __proto__ key as data and leaves the prototype alone", () => {
        const got = decode(JSON.parse('{"__proto__":{"batchId":"1"}}'));
        expect(Object.getPrototypeOf(got)).to.equal(Object.prototype);
        expect(Object.getOwnPropertyDescriptor(got, "__proto__")?.value).to.deep.equal({ batchId: 1n });
    });
});

describe("u64 request parameters", () => {
    it("sends a batch id above 2^53 as a decimal string", () =>
        withClient([], async (client, requests) => {
            const error = await client.getBatch(1, MAX).then(() => null, (e: Error) => e);
            expect(error).to.be.instanceOf(NotFoundError);
            expect(requests.at(-1)).to.deep.equal({ method: "zeno_getBatch", params: [1, MAX_TEXT] });
        }));

    it("sends fromBatch and toBatch as decimal strings and limit as a number", () => {
        const sent = { domainId: 1, fromBatch: "5", toBatch: "3", limit: 5 };
        const answer = syntheticError("zeno_getEvents", [sent], -32004, "empty");
        return withClient([answer], async (client, requests) => {
            await client.getEvents({ domainId: 1, fromBatch: 5, toBatch: 3n, limit: 5 }).catch(() => undefined);
            expect(requests.at(-1)?.params).to.deep.equal([sent]);
        });
    });

    it("sends inputKind as a number", () => {
        const sent = { domainId: 1, inputKind: 0 };
        return withClient([syntheticError("zeno_getInputs", [sent], -32004, "empty")], async (client, requests) => {
            await client.getInputs({ domainId: 1, inputKind: 0 }).catch(() => undefined);
            expect(requests.at(-1)?.params).to.deep.equal([sent]);
        });
    });

    it("sends a simulation's plasmaLimit as a decimal string", () => {
        const input = { kind: "CallL2" as const, sender: "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f", targetContract: "00".repeat(32), payload: "" };
        const sent = { ...input, plasmaLimit: "1000" };
        return withClient([syntheticError("zeno_simulate", [1, sent], -32006, "simulation is disabled")], async (client, requests) => {
            const error = await client.simulate(1, { ...input, plasmaLimit: 1000n }).then(() => null, (e: Error) => e);
            expect(error).to.be.instanceOf(SimulationUnavailableError);
            expect(requests.at(-1)?.params).to.deep.equal([1, sent]);
        });
    });

    it("sends a read's numeric tag as a decimal string", () =>
        withClient([], async (client, requests) => {
            const [domain, view, params] = call("read contract at batch 0").params as [number, string, Record<string, unknown>];
            await client.read(domain, view, params, 0);
            const sent = requests.filter((r) => r.method === "zeno_read");
            expect(sent.at(-1)?.params.at(-1)).to.equal("0");
        }));

    it("refuses a u64 parameter outside 0 to 2^64 - 1 before any request", () =>
        withClient([], async (client, requests) => {
            for (const bad of [-1n, 2n ** 64n, 1.5, 2 ** 53, -1]) {
                const error = await client.getBatch(1, bad).then(() => null, (e: Error) => e);
                expect(error, String(bad)).to.be.instanceOf(RangeError);
            }
            const error = await client.getEvents({ domainId: 1, fromBatch: 2n ** 64n }).then(() => null, (e: Error) => e);
            expect(error).to.be.instanceOf(RangeError);
            expect(requests).to.have.length(0);
        }));
});

describe("a u64 of 2^64 - 1 from the gateway", () => {
    it("passes through getBatch to the client unchanged", async () => {
        const served = tampered("getBatch latest", (r) => {
            r.batchId = MAX_TEXT;
            r.firstInputSeq = MAX_TEXT;
            r.lastInputSeq = MAX_TEXT;
            r.inputs[0].globalInputIndex = MAX_TEXT;
        }, [1, MAX_TEXT]);
        const source = standIn(async () => entryOf(result("getBatch latest")), { nextBatchId: 2n ** 64n });
        const answer = await withClient([served], (client) => client.getBatch(1), source);
        expect(answer.check.rootChecked).to.equal(true);
        const proven = answer as unknown as { batchId: bigint; unproven: { lastInputSeq: bigint; firstInputSeq: bigint; inputs: { globalInputIndex: bigint }[] } };
        expect(proven.batchId).to.equal(MAX);
        expect(proven.unproven.firstInputSeq).to.equal(MAX);
        expect(proven.unproven.lastInputSeq).to.equal(MAX);
        expect(proven.unproven.inputs[0].globalInputIndex).to.equal(MAX);
    });

    it("passes through getHead to the client unchanged", async () => {
        const served = tampered("getHead", (r) => { r.latest.batchId = MAX_TEXT; });
        const head = await withClient([served], (client) => client.getHead(1));
        expect(head.unverified.latest?.batchId).to.equal(MAX);
    });
});

describe("a u64 the gateway sends as a JSON number", () => {
    it("fails getBatch before any Settlement batch read", async () => {
        const served = tampered("getBatch latest", (r) => { r.batchId = 3; }, [1, "3"]);
        const source = standIn({ 3: entryOf(result("getBatch latest")) });
        const error = await withClient([served], (client) => rejection(client.getBatch(1)), source);
        expect(error.check).to.equal("result structure");
        expect(error.message).to.match(/batchId/);
        expect(source.reads.filter((r) => r.startsWith("batch "))).to.deep.equal([]);
    });

    it("fails getReceipt on a numeric gasUsed", async () => {
        const hash = call("getReceipt success").params[0] as string;
        const served = tampered("getReceipt success", (r) => { r.receipt.gasUsed = Number(r.receipt.gasUsed); });
        const error = await withClient([served], (client) => rejection(client.getReceipt(hash)));
        expect(error.check).to.equal("result structure");
        expect(error.message).to.match(/receipt\.gasUsed/);
    });

    it("fails getHead on a numeric lastInputSeq", async () => {
        const served = tampered("getHead", (r) => { r.latest.lastInputSeq = 7; });
        const error = await withClient([served], (client) => rejection(client.getHead(1)));
        expect(error.check).to.equal("result structure");
        expect(error.message).to.match(/latest\.lastInputSeq/);
    });

    it("fails a heads notification: no handler runs and onError receives the failure", async () => {
        let deliver: ((p: { subscription: string; result: unknown }) => void) | null = null;
        const source: NotificationSource = {
            onNotification: (handler) => {
                deliver = handler;
                return () => { deliver = null; };
            },
        };
        const rpc = { sendRequest: async (method: string) => (method === "zeno_subscribe" ? "sub-1" : true) } as Client;
        const errors: Error[] = [];
        const gateway = new GatewayClient(rpc, { notifications: source, onError: (e) => errors.push(e) });
        const head = result("getHead");
        const got: unknown[] = [];
        await gateway.subscribe("heads", [1], (r) => got.push(r));
        deliver!({ subscription: "sub-1", result: { ...head, latest: { ...head.latest, batchId: 3 } } });
        expect(got).to.have.length(0);
        expect(errors).to.have.length(1);
        expect(errors[0]).to.be.instanceOf(GatewayVerificationError);
        expect((errors[0] as GatewayVerificationError).check).to.equal("result structure");

        deliver!({ subscription: "sub-1", result: head });
        expect(got).to.have.length(1);
        expect((got[0] as { unverified: { latest: { batchId: bigint } } }).unverified.latest.batchId).to.equal(3n);
    });

    it("decodes a notification that arrives before the handler is stored", async () => {
        let deliver: ((p: { subscription: string; result: unknown }) => void) | null = null;
        const source: NotificationSource = {
            onNotification: (handler) => {
                deliver = handler;
                return () => undefined;
            },
        };
        const head = result("getHead");
        const rpc = {
            sendRequest: async (method: string) => {
                if (method === "zeno_subscribe") {
                    deliver!({ subscription: "sub-1", result: head });
                    return "sub-1";
                }
                return true;
            },
        } as Client;
        const got: { unverified: { latest: { batchId: bigint } } }[] = [];
        await new GatewayClient(rpc, { notifications: source }).subscribe("heads", [1], (r) => got.push(r as never));
        expect(got.map((r) => r.unverified.latest.batchId)).to.deep.equal([3n]);
    });
});

describe("the recorded gateway's u64 rule", () => {
    it("refuses a batch id sent as a number with -32602", () => {
        const refused = call("error batch id as number");
        expect(refused.params).to.deep.equal([1, 0]);
        expect(refused.response.error?.code).to.equal(-32602);
    });

    it("answers the largest batch id with -32004", () => {
        expect(call("getBatch by id max u64").response.error?.code).to.equal(-32004);
    });

    it("carries only canonical u64 strings in every recorded result", () => {
        let results = 0;
        for (const entry of recorded) {
            if (entry.response.result === undefined) continue;
            results++;
            expect(() => decodeU64s(entry.method, entry.response.result), entry.name).to.not.throw();
        }
        expect(results).to.be.greaterThan(20);
    });
});
