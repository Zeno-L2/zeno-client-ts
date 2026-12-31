import { expect } from "chai";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { settlement } from "znn-typescript-sdk";
import type { Client } from "znn-typescript-sdk";
import {
    DomainInconsistentError,
    GatewayClient,
    GatewayError,
    InvalidParamsError,
    NotFoundError,
    SimulationRetryableError,
    SimulationUnavailableError,
    TagUnavailableError,
    UnknownDomainError,
    UnknownViewError,
    UnsupportedProfileError,
    ZenoCodecError,
    encodeTag,
    registerInterfaceEncoder,
    registerPathDerivation,
    wasmPathDerivation,
    zenoSelectorV1,
    stateValue,
} from "../../src/index.js";
import type { NotificationSource } from "../../src/index.js";
import { GATEWAY_FIXTURE_SHA256, call, startReplay, syntheticError, wire } from "./replay.js";
import type { Replay } from "./replay.js";
import { body } from "./settlement.js";

const SIMULATE_INPUT = {
    kind: "CallL2" as const,
    sender: "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f",
    targetContract: "00".repeat(32),
    payload: "",
    plasmaLimit: 1000n,
};
const SIMULATE_INPUT_WIRE = { ...SIMULATE_INPUT, plasmaLimit: "1000" };

interface ReadAnswerFields { domainId: number; batchId: string; postStateRoot: string; view: string; result: unknown }

const strip = <T extends { check?: unknown }>(value: T): Omit<T, "check"> => {
    const rest = { ...value };
    delete rest.check;
    return rest;
};

const result = (name: string) => (call(name).response as { result: Record<string, unknown> }).result;

describe("GatewayClient", () => {
    let replay: Replay;
    let client: GatewayClient;

    before(async () => {
        replay = await startReplay([
            syntheticError("zeno_getBatch", [1, "pending"], -32002, "pending is not served by a remote gateway"),
            syntheticError("zeno_getHead", [7], -32003, "domain 7 is inconsistent"),
            syntheticError("zeno_simulate", [1, SIMULATE_INPUT_WIRE], -32006, "simulation is disabled"),
        ]);
        client = await GatewayClient.connect(replay.url);
    });
    after(async () => {
        client.close();
        await replay.close();
    });

    it("is the recorded executor fixture", () => {
        const file = readFileSync(new URL("../fixtures/gateway/gateway-go.json", import.meta.url));
        expect(createHash("sha256").update(file).digest("hex")).to.equal(GATEWAY_FIXTURE_SHA256);
    });

    describe("generic methods", () => {
        it("chainInfo returns the domain's profiles and views", async () => {
            const { unverified: info } = await client.chainInfo(1);
            expect(wire(info)).to.deep.equal(result("chainInfo"));
            expect(info.profiles[0].name).to.equal("contracts/1");
            expect(info.views.map((v) => v.name)).to.include.members(["contract", "storage", "contractsByDeployer", "module"]);
        });

        it("reads the description again until the gateway has read the domain's record", async () => {
            // What the gateway answers before its first poll reads the record.
            const early = { ...result("chainInfo"), runtimeKind: null, stfSpecHash: null, chain_id: null, status: "SYNCING", profiles: [], views: [] };
            const answers = [early, early, result("chainInfo")];
            let sent = 0;
            const rpc = { sendRequest: async () => answers[sent++], stop: () => undefined } as unknown as Client;
            const gateway = new GatewayClient(rpc);
            for (let i = 1; i <= 2; i++) {
                const error = await gateway.contracts(1).then(() => null, (e: unknown) => e);
                expect(error).to.be.instanceOf(UnsupportedProfileError);
                expect(sent).to.equal(i);
            }
            expect((await gateway.contracts(1)).features.storageQuota).to.equal(true);
            await gateway.contracts(1);
            expect((await gateway.info(1)).unverified.runtimeKind).to.equal("WASM");
            expect(sent).to.equal(3);
        });

        it("getHead returns the three heads and the status", async () => {
            const { unverified: head } = await client.getHead(1);
            expect(wire(head)).to.deep.equal(result("getHead"));
            expect(head.status).to.equal("OK");
            expect(head.finalized).to.equal(null);
        });

        it("getBatch defaults to latest and takes a batch id", async () => {
            expect(wire((await client.getBatch(1) as { unverified: unknown }).unverified)).to.deep.equal(result("getBatch latest"));
            expect(wire((await client.getBatch(1, 0n) as { unverified: unknown }).unverified)).to.deep.equal(result("getBatch by id"));
        });

        it("getReceipt returns a receipt, return data and the decoded input", async () => {
            const hash = (call("getReceipt success").params as string[])[0];
            const { unverified: r } = await client.getReceipt(hash);
            expect(wire(r)).to.deep.equal(result("getReceipt success"));
            expect(r.receipt.status).to.equal("SUCCESS");
            expect(r.input?.kind).to.equal("ChunkedInputFinalize");
        });

        it("getReceiptProof returns the recorded result", async () => {
            const hash = (call("getReceiptProof").params as string[])[0];
            expect(wire((await client.getReceiptProof(hash)).unverified)).to.deep.equal(result("getReceiptProof"));
        });

        it("getStateAt keeps the present and absent cases apart", async () => {
            const [domain, path] = call("getStateAt").params as [number, string];
            const { unverified: s } = await client.getStateAt(domain, path);
            expect(s.present).to.equal(true);
            expect(s.state.present).to.equal(true);
            expect(stateValue(false, null)).to.deep.equal({ present: false });
            const empty = stateValue(true, "");
            expect(empty.present && empty.value.length).to.equal(0);
        });

        it("stateValue refuses a non-hex value as a ZenoCodecError before allocating", () => {
            const started = Date.now();
            expect(() => stateValue(true, { length: 500_000_000 } as unknown as string)).to.throw(ZenoCodecError, "a state value is not even-length hex");
            expect(Date.now() - started).to.be.below(2000);
        });

        it("getProof returns one proof per path", async () => {
            const [domain, paths] = call("getProof").params as [number, string[]];
            const p = await client.getProof(domain, paths);
            const recorded = result("getProof") as { domainId: number; batchId: string; postStateRoot: string; proofs: { path: string; present: boolean; value: string | null; proof: string }[] };
            expect(body(strip(p))).to.deep.equal({
                domainId: recorded.domainId,
                batchId: BigInt(recorded.batchId),
                postStateRoot: recorded.postStateRoot,
                proofs: recorded.proofs.map(({ path, present, value, proof }) => ({ path, present, value, proof })),
            });
        });

        it("getInputs, getEvents and getOutbox take a filter and return a page", async () => {
            const inputs = call("getInputs by contract").params[0] as { domainId: number; contractId: string };
            expect(wire((await client.getInputs(inputs)).unverified)).to.deep.equal(result("getInputs by contract"));
            expect(wire((await client.getEvents({ domainId: 1 })).unverified)).to.deep.equal(result("getEvents"));
            expect((await client.getOutbox({ domainId: 1 })).unverified.items).to.deep.equal([]);
        });

        it("getOutboxProof returns a proof that rebuilds the batch outbox root", async () => {
            const id = (call("outbox getOutboxProof 0").params as string[])[0];
            const p = await client.getOutboxProof(id);
            const { inclusionProof, outboxRoot, message } = body<{ inclusionProof: string; outboxRoot: string; message: string }>(p);
            const root = settlement.outboxProofRoot(Buffer.from(message, "hex"), Buffer.from(inclusionProof, "hex"));
            expect(root.toString()).to.equal(outboxRoot);
        });

        it("getBundle and getReceiptSidecar return the raw files", async () => {
            const hash = (call("getBundle").params as string[])[0];
            expect((await client.getBundle(hash)).bundle).to.equal(result("getBundle").bundle);
            expect((await client.getReceiptSidecar(hash)).unverified.sidecar).to.equal(result("getReceiptSidecar").sidecar);
        });

        it("read runs a view with a parameter object and an optional tag", async () => {
            const [domain, view, params] = call("read contract").params as [number, string, Record<string, unknown>];
            const rebuilt = (name: string) => {
                const { domainId, batchId, postStateRoot, view: answered, result: viewResult } = result(name) as unknown as ReadAnswerFields;
                return { domainId, batchId, postStateRoot, view: answered, result: viewResult, unproven: null };
            };
            expect(wire(body(strip(await client.read(domain, view, params))))).to.deep.equal(rebuilt("read contract"));
            expect(wire(body(strip(await client.read(domain, view, params, 0))))).to.deep.equal(rebuilt("read contract at batch 0"));
        });

        it("sends no tag parameter when none is given", async () => {
            await client.getHead(1);
            await client.getBatch(1);
            const sent = replay.requests.filter((r) => r.method === "zeno_getBatch" && r.params.length === 1);
            expect(sent.length).to.be.greaterThan(0);
        });
    });

    describe("errors", () => {
        const rejects = async (promise: Promise<unknown>) => {
            try {
                await promise;
            } catch (error) {
                return error as GatewayError;
            }
            throw new Error("expected the call to fail");
        };

        it("maps each gateway code to a typed error", async () => {
            expect(await rejects(client.getHead(99))).to.be.instanceOf(UnknownDomainError);
            expect(await rejects(client.getBatch(1, "pending"))).to.be.instanceOf(TagUnavailableError);
            expect(await rejects(client.getHead(7))).to.be.instanceOf(DomainInconsistentError);
            expect(await rejects(client.getReceipt((call("error receipt not found").params as string[])[0]))).to.be.instanceOf(NotFoundError);
            expect(await rejects(client.read(1, "nope", {}))).to.be.instanceOf(UnknownViewError);
            expect(await rejects(client.simulate(1, SIMULATE_INPUT))).to.be.instanceOf(SimulationUnavailableError);
        });

        it("maps -32003 with the executor's message to DomainInconsistentError", async () => {
            const rpc = { sendRequest: async () => { throw { code: -32003, message: "the domain is INCONSISTENT from batch 3" }; } } as unknown as Client;
            const error = await rejects(new GatewayClient(rpc).getBatch(1));
            expect(error).to.be.instanceOf(DomainInconsistentError);
            expect(error.message).to.equal("the domain is INCONSISTENT from batch 3");
        });

        const RETRYABLE: [string, string][] = [
            ["no simulator is free; retry later", "busy"],
            ["the simulator stopped during the simulation; retry", "stopped"],
            ["the simulator is restarting under the domain's new runtimeConfig; retry", "restarting"],
        ];
        const simulating = (answers: (() => unknown)[]) => {
            let calls = 0;
            const rpc = {
                sendRequest: async () => {
                    const answer = answers[Math.min(calls++, answers.length - 1)]();
                    return answer;
                },
            } as unknown as Client;
            return { gateway: new GatewayClient(rpc), calls: () => calls };
        };
        const refuse = (message: string) => () => { throw { code: -32006, message }; };
        const simulated = () => ({ ...result("getHead"), verified: true, simulated: false, status: "SUCCESS" });

        it("types the three retryable simulation answers", async () => {
            for (const [message, reason] of RETRYABLE) {
                const error = await rejects(simulating([refuse(message)]).gateway.simulate(1, SIMULATE_INPUT));
                expect(error, message).to.be.instanceOf(SimulationRetryableError);
                expect(error, message).to.be.instanceOf(SimulationUnavailableError);
                expect((error as SimulationRetryableError).reason).to.equal(reason);
            }
            const disabled = await rejects(client.simulate(1, SIMULATE_INPUT));
            expect(disabled).to.be.instanceOf(SimulationUnavailableError);
            expect(disabled).to.not.be.instanceOf(SimulationRetryableError);
        });

        it("retries a simulation once after a runtimeConfig restart", async () => {
            const rig = simulating([refuse(RETRYABLE[2][0]), simulated]);
            const got = await rig.gateway.simulate(1, SIMULATE_INPUT);
            expect(got.simulated).to.equal(true);
            expect(rig.calls()).to.equal(2);
        });

        it("throws after a second restart", async () => {
            const rig = simulating([refuse(RETRYABLE[2][0])]);
            expect(await rejects(rig.gateway.simulate(1, SIMULATE_INPUT))).to.be.instanceOf(SimulationRetryableError);
            expect(rig.calls()).to.equal(2);
        });

        it("does not retry a busy or stopped simulator", async () => {
            for (const [message] of RETRYABLE.slice(0, 2)) {
                const rig = simulating([refuse(message)]);
                await rejects(rig.gateway.simulate(1, SIMULATE_INPUT));
                expect(rig.calls(), message).to.equal(1);
            }
        });

        it("returns a simulation as unverified whatever the gateway says", async () => {
            const got = await simulating([simulated]).gateway.simulate(1, SIMULATE_INPUT);
            expect(got.verified).to.equal(false);
            expect(got.simulated).to.equal(true);
        });

        it("refuses a registry overwrite", () => {
            expect(() => registerPathDerivation(wasmPathDerivation)).to.throw(/already registered/);
            expect(() => registerInterfaceEncoder(zenoSelectorV1)).to.throw(/already registered/);
        });

        it("maps a missing receipt proof to NotFoundError", async () => {
            const hash = (call("error receipt proof not found").params as string[])[0];
            expect(await rejects(client.getReceiptProof(hash))).to.be.instanceOf(NotFoundError);
        });

        it("keeps the code and method on the error", async () => {
            const error = await rejects(client.getHead(99));
            expect(error.code).to.equal(-32001);
            expect(error.method).to.equal("zeno_getHead");
            expect(error.message).to.equal("unknown domain 99");
        });

        it("maps invalid params", async () => {
            const bad = await rejects((client as unknown as { call: (m: string, p: unknown[]) => Promise<unknown> }).call("zeno_getHead", []));
            expect(bad).to.be.instanceOf(InvalidParamsError);
        });

        it("passes a transport failure through unchanged", async () => {
            const dead = new GatewayClient({ sendRequest: () => Promise.reject(new Error("socket closed")) } as Client);
            const error = await rejects(dead.getHead(1));
            expect(error).to.not.be.instanceOf(GatewayError);
            expect(error.message).to.equal("socket closed");
        });
    });

    describe("tags", () => {
        it("encodes names as strings and batch ids as decimal strings", () => {
            expect(encodeTag("finalized")).to.equal("finalized");
            expect(encodeTag(7n)).to.equal("7");
            expect(encodeTag(0)).to.equal("0");
            expect(encodeTag(2n ** 64n - 1n)).to.equal("18446744073709551615");
        });

        it("rejects a batch id that is not a u64", () => {
            expect(() => encodeTag(2n ** 64n)).to.throw(RangeError);
            expect(() => encodeTag(-1)).to.throw(RangeError);
            expect(() => encodeTag(1.5)).to.throw(RangeError);
            expect(() => encodeTag(2 ** 53)).to.throw(RangeError);
        });
    });

    describe("subscribe", () => {
        class FakeSource implements NotificationSource {
            handler: ((p: { subscription: string; result: unknown }) => void) | null = null;
            onNotification(handler: (p: { subscription: string; result: unknown }) => void) {
                this.handler = handler;
                return () => {
                    this.handler = null;
                };
            }
        }

        const rig = () => {
            const source = new FakeSource();
            const sent: { method: string; params: unknown[] }[] = [];
            const rpc = {
                sendRequest: async (method: string, params: unknown[] = []) => {
                    sent.push({ method, params });
                    return method === "zeno_subscribe" ? "sub-1" : true;
                },
            } as Client;
            return { source, sent, gateway: new GatewayClient(rpc, { notifications: source }) };
        };

        it("needs a notification source", async () => {
            const gateway = new GatewayClient({ sendRequest: async () => "x" } as Client);
            let failed = false;
            try {
                await gateway.subscribe("heads", [1], () => undefined);
            } catch {
                failed = true;
            }
            expect(failed).to.equal(true);
        });

        it("delivers notifications for its subscription id only", async () => {
            const { source, sent, gateway } = rig();
            const got: unknown[] = [];
            await gateway.subscribe("heads", [1], (r) => got.push(r));
            expect(sent[0]).to.deep.equal({ method: "zeno_subscribe", params: ["heads", 1] });
            source.handler?.({ subscription: "other", result: { ignored: true } });
            source.handler?.({ subscription: "sub-1", result: { domainId: 1 } });
            expect(got).to.deep.equal([{ unverified: { domainId: 1 } }]);
        });

        it("sends the events tag as given", async () => {
            const { sent, gateway } = rig();
            await gateway.subscribe("events", [{ domainId: 1 }, "pending"], () => undefined);
            expect(sent[0].params).to.deep.equal(["events", { domainId: 1 }, "pending"]);
        });

        it("stops delivery and unsubscribes", async () => {
            const { source, sent, gateway } = rig();
            const got: unknown[] = [];
            const stop = await gateway.subscribe("receipt", ["ab".repeat(32)], (r) => got.push(r));
            await stop();
            source.handler?.({ subscription: "sub-1", result: { tag: "latest" } });
            expect(got).to.deep.equal([]);
            expect(sent[sent.length - 1]).to.deep.equal({ method: "zeno_unsubscribe", params: ["sub-1"] });
        });

        it("reports a receipt as pending, latest and finalized in turn", async () => {
            const { source, gateway } = rig();
            const tags: string[] = [];
            await gateway.subscribe("receipt", ["ab".repeat(32)], (r) => tags.push(r.unverified.tag));
            for (const tag of ["pending", "latest", "finalized"]) {
                source.handler?.({ subscription: "sub-1", result: { domainId: 1, batchId: "3", daHash: "", sendHash: "", tag, verified: tag !== "pending", removed: false } });
            }
            expect(tags).to.deep.equal(["pending", "latest", "finalized"]);
        });

        it("keeps a notification that arrives before the handler is stored", async () => {
            const source = new FakeSource();
            const rpc = {
                sendRequest: async (method: string) => {
                    if (method === "zeno_subscribe") {
                        source.handler?.({ subscription: "sub-1", result: { early: true } });
                        return "sub-1";
                    }
                    return true;
                },
            } as Client;
            const gateway = new GatewayClient(rpc, { notifications: source });
            const got: unknown[] = [];
            await gateway.subscribe("heads", [1], (r) => got.push(r));
            expect(got).to.deep.equal([{ unverified: { early: true } }]);
        });
    });
});
