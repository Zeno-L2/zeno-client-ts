import { createHash } from "node:crypto";
import { expect } from "chai";
import { Hash } from "znn-typescript-sdk";
import type { Client } from "znn-typescript-sdk";
import { GatewayClient, GatewayVerificationError, verifyProofs } from "../../src/index.js";
import type { BatchSource, SettlementBatchEntry } from "../../src/index.js";
import { BatchRootCache } from "../../src/gateway/verify.js";

const domainId = 3;
const batchId = 0;
const root = "00".repeat(32);
const batch = {
    domainId, batchId, verified: true,
    preStateRoot: root, postStateRoot: root, inputRoot: root,
    receiptRoot: root, eventRoot: root, outboxRoot: root, daHash: root,
};
const hash = Hash.parse(root);
const entry: SettlementBatchEntry = {
    preStateRoot: hash, postStateRoot: hash, inputRoot: hash,
    receiptRoot: hash, eventRoot: hash, outboxRoot: hash, daHash: hash, isFinalized: true,
};

function fake(result: unknown, batches?: BatchSource): GatewayClient {
    return new GatewayClient({ sendRequest: async () => result } as unknown as Client, { batches });
}

async function rejectedCheck(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        expect(error).to.be.instanceOf(GatewayVerificationError);
        return (error as GatewayVerificationError).check;
    }
    throw new Error("expected a GatewayVerificationError");
}

describe("gateway verification boundaries", () => {
    it("resolves the default and finalized heads through Settlement on every call", async () => {
        const heads: [number, string][] = [];
        let entries = 0;
        const batches: BatchSource = Object.assign(async () => {
            entries++;
            return entry;
        }, {
            head: async (domain: number, tag: "latest" | "finalized") => {
                heads.push([domain, tag]);
                return batchId;
            },
        });
        const client = fake(batch, batches);
        expect((await client.getBatch(domainId)).check.rootChecked).to.equal(true);
        expect((await client.getBatch(domainId, "finalized")).check.rootChecked).to.equal(true);
        expect((await client.getBatch(domainId, "finalized")).check.rootChecked).to.equal(true);
        expect(heads).to.deep.equal([[domainId, "latest"], [domainId, "finalized"], [domainId, "finalized"]]);
        expect(entries).to.equal(3);
    });

    it("reports a named head as unchecked when only indexed entries are available", async () => {
        const client = fake(batch, async () => entry);
        expect((await client.getBatch(domainId, BigInt(batchId))).check.rootChecked).to.equal(true);
        expect((await client.getBatch(domainId)).check.rootChecked).to.equal(false);
    });

    it("checks named head freshness against the current Settlement selector", async () => {
        const cache = new BatchRootCache(Object.assign(async () => entry, {
            head: async () => 2,
        }));
        for (const tag of ["latest", "finalized"] as const) {
            expect(await cache.checkTag("check", entry, domainId, 2, tag)).to.equal(true);
            expect(await rejectedCheck(cache.checkTag("check", entry, domainId, 1, tag))).to.equal("batch freshness");
        }
    });

    it("returns a state value for the requested domain and indexed batch", async () => {
        const client = fake({ domainId, batchId, verified: true, postStateRoot: root, path: root, present: false, value: null });
        const result = await client.getStateAt(domainId, root, batchId);
        expect(result.state).to.deep.equal({ present: false });
    });

    it("requires a domain in a gateway result even when Settlement is absent", async () => {
        const client = fake({ batchId, verified: false });
        expect(await rejectedCheck(client.getBatch(domainId, batchId))).to.equal("result structure");
    });

    it("matches a numeric selector against the response metadata", async () => {
        const client = fake({ domainId, batchId, verified: false });
        expect(await rejectedCheck(client.getBatch(domainId, 1n))).to.equal("batch id");
    });

    it("checks the value field of an absence result before parsing its proof", () => {
        expect(() => verifyProofs("check", root, [{ path: root, present: false, value: "", proof: "" }]))
            .to.throw(GatewayVerificationError, "an absent proof carries a value");
    });

    it("checks the SHA3-256 of returned bundle bytes against the requested digest", async () => {
        const original = Buffer.from("bundle");
        const daHash = createHash("sha3-256").update(original).digest("hex");
        const client = fake({ daHash, bundle: original.toString("hex") });
        expect((await client.getBundle(daHash)).bundle).to.equal(original.toString("hex"));
        const different = fake({ daHash, bundle: "" });
        expect(await rejectedCheck(different.getBundle(daHash))).to.equal("bundle hash");
    });

    it("keeps recent finalized entries when the cache reaches its limit", async () => {
        const reads = new Map<number, number>();
        const cache = new BatchRootCache(async (_domain, id) => {
            reads.set(id, (reads.get(id) ?? 0) + 1);
            return entry;
        });
        for (let id = 0; id < 256; id++) await cache.entry("check", domainId, id);
        await cache.entry("check", domainId, 0);
        await cache.entry("check", domainId, 256);
        await cache.entry("check", domainId, 0);
        await cache.entry("check", domainId, 1);
        expect(reads.get(0)).to.equal(1);
        expect(reads.get(1)).to.equal(2);
    });
});
