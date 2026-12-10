import { expect } from "chai";
import type { Client } from "znn-typescript-sdk";
import {
    ContractsProfile,
    DomainInconsistentError,
    GatewayClient,
    GatewayProtocolError,
    GatewayVerificationError,
    SimulationRetryableError,
    SimulationUnavailableError,
} from "../../src/index.js";
import { mapGatewayError } from "../../src/gateway/errors.js";
import { HttpClient } from "../../src/gateway/http.js";
import type { ContractInterface } from "../../src/index.js";

const RESTARTING = "the simulator is restarting under the domain's new runtimeConfig; retry";
const BUSY = "no simulator is free; retry later";
const INPUT = { kind: "CallL2", sender: "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f", contractId: "11".repeat(32), plasmaLimit: 1n, payload: "" };

describe("gateway errors a hostile gateway shapes", () => {
    const map = (code: number, message: unknown, data?: unknown) =>
        mapGatewayError({ code, message, data }, "zeno_simulate") as SimulationUnavailableError;

    it("types a retryable answer only for code -32006 and the exact message", () => {
        expect(map(-32006, RESTARTING)).to.be.instanceOf(SimulationRetryableError);
        expect(map(-32003, RESTARTING)).to.be.instanceOf(DomainInconsistentError);
        expect(map(-32003, RESTARTING)).to.not.be.instanceOf(SimulationRetryableError);
        for (const near of [`${RESTARTING} `, RESTARTING.toUpperCase(), `${RESTARTING}${"x".repeat(600)}`, BUSY.slice(1), "", "constructor", "toString", "__proto__"]) {
            const error = map(-32006, near);
            expect(error, near.slice(0, 30)).to.be.instanceOf(SimulationUnavailableError);
            expect(error, near.slice(0, 30)).to.not.be.instanceOf(SimulationRetryableError);
        }
    });

    it("keeps 512 characters of a mapped message and shows its data within 1 000", () => {
        const long = map(-32001, "m".repeat(2000));
        expect(long.message.length).to.be.within(100, 515);
        expect(map(-32001, "m", { a: { b: [1, 2, 3] } }).data).to.be.a("string");
        const data = map(-32001, "m", "d".repeat(5000)).data as string;
        expect(data.length).to.be.at.most(1003);
        expect(map(-32001, "m").data).to.equal(undefined);
    });

    it("does not retry a simulation when the failure is a verification failure", async () => {
        let calls = 0;
        const rpc = { sendRequest: async () => { calls++; return 7; } } as unknown as Client;
        let thrown: unknown;
        try {
            await new GatewayClient(rpc).simulate(1, INPUT as never);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(GatewayVerificationError);
        expect((thrown as GatewayVerificationError).check).to.equal("result structure");
        expect(calls).to.equal(1);
    });
});

describe("an HTTP reply bound to its own request", () => {
    it("refuses a reply that repeats an earlier id", async () => {
        const http = new HttpClient("http://gateway", 10_000, async () => new Response('{"jsonrpc":"2.0","id":1,"result":1}'));
        expect(await http.sendRequest("zeno_getHead", [1])).to.equal(1);
        let thrown: unknown;
        try {
            await http.sendRequest("zeno_getHead", [1]);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(GatewayProtocolError);
    });
});

describe("interface binding against a view the client did not check", () => {
    const file = { code_hash: "ab".repeat(32) } as ContractInterface;
    const view = { domainId: 1, batchId: 0, postStateRoot: "00".repeat(32), view: "contract" };
    const profileOver = (answer: unknown) =>
        new ContractsProfile({ read: async () => answer } as unknown as GatewayClient, 1, { name: "contracts/1", features: {}, interfaceEncodings: [] });
    const refused = async (answer: unknown) => {
        let thrown: unknown;
        try {
            await profileOver(answer).checkInterface("11".repeat(32), file);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).to.be.instanceOf(GatewayVerificationError);
        expect((thrown as GatewayVerificationError).check).to.equal("interface binding");
        expect((thrown as Error).message).to.match(/not checked against Settlement's root/);
    };

    it("refuses a view whose root Settlement did not confirm", () =>
        refused({ ...view, result: { sourceCodeHash: "ab".repeat(32) }, unproven: null, check: { proofs: 5, rootChecked: false, pathsChecked: true } }));

    it("refuses a view held under unverified", () =>
        refused({ unverified: { ...view, result: { sourceCodeHash: "ab".repeat(32) } }, check: { proofs: 5, rootChecked: true, pathsChecked: true } }));
});
