import { readFileSync } from "node:fs";
import { expect } from "chai";
import { sha3_256 } from "@noble/hashes/sha3";
import { Address, Hash, SettlementApi, settlement } from "znn-typescript-sdk";
import {
    DeployerOp,
    WASM_DEPLOYER,
    ZenoCodecError,
    encodeDeployCall,
    encodeTransferOwnershipCall,
    encodeUpgradeCall,
    prepareDeploy,
} from "../src/index.js";

const { UpgradePolicy } = settlement;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fromHex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));
const hash = (byte: string) => new Hash(Buffer.from(byte.repeat(32), "hex"));
const owner = Address.fromCore(fromHex("00" + "72".repeat(19)));
const zeroOwner = Address.fromCore(new Uint8Array(20));

describe("WASM_DEPLOYER calls", () => {
    it("names the deployer with SHA3-256 of the reserved string", () => {
        expect(WASM_DEPLOYER.toString()).to.equal("b5dc1ed5135bea201d009ababeab2a1c516a27bf5fa4fb06639e35c2f41493c9");
        expect(hex(WASM_DEPLOYER.getBytes())).to.equal("b5dc1ed5135bea201d009ababeab2a1c516a27bf5fa4fb06639e35c2f41493c9");
        expect(DeployerOp).to.deep.equal({ DEPLOY: 0, UPGRADE: 1, TRANSFER_OWNERSHIP: 2 });
    });

    it("encodes a DEPLOY of an immutable contract", () => {
        const payload = encodeDeployCall({ upgradePolicy: UpgradePolicy.IMMUTABLE, owner: zeroOwner }, fromHex("01020304"));
        expect(payload.length).to.equal(68);
        expect(hex(payload)).to.equal("00" + "00".repeat(32) + "00000017" + "0001" + "00" + "00".repeat(20) + "00000004" + "01020304");
    });

    it("encodes a DEPLOY of an owner-upgradeable contract", () => {
        const payload = encodeDeployCall({ upgradePolicy: UpgradePolicy.OWNER_UPGRADEABLE, owner }, fromHex("01020304"));
        expect(hex(payload)).to.equal(
            "00" + "00".repeat(32) + "00000017" + "0001" + "01" + "00" + "72".repeat(19) + "00000004" + "01020304"
        );
    });

    it("encodes an UPGRADE with empty metadata", () => {
        const payload = encodeUpgradeCall(hash("11"), fromHex("0061736d"));
        expect(hex(payload)).to.equal("01" + "11".repeat(32) + "00000000" + "00000004" + "0061736d");
    });

    it("encodes a TRANSFER_OWNERSHIP, including a renounce to the zero address", () => {
        expect(hex(encodeTransferOwnershipCall(hash("22"), owner))).to.equal(
            "02" + "22".repeat(32) + "00000014" + "00" + "72".repeat(19) + "00000000"
        );
        expect(hex(encodeTransferOwnershipCall(hash("22"), zeroOwner))).to.equal(
            "02" + "22".repeat(32) + "00000014" + "00".repeat(20) + "00000000"
        );
    });

    it("refuses a transfer to an owner that is not 20 bytes", () => {
        for (const size of [19, 21]) {
            const wrong = new Address("z", Buffer.alloc(size));
            expect(() => encodeTransferOwnershipCall(hash("22"), wrong)).to.throw(ZenoCodecError, /not 20/);
        }
    });

    it("refuses an empty module and metadata the runtime would refuse", () => {
        const immutable = { upgradePolicy: UpgradePolicy.IMMUTABLE, owner: zeroOwner };
        expect(() => encodeDeployCall(immutable, new Uint8Array(0))).to.throw(ZenoCodecError);
        expect(() => encodeUpgradeCall(hash("11"), new Uint8Array(0))).to.throw(ZenoCodecError);
        expect(() => encodeDeployCall({ upgradePolicy: UpgradePolicy.IMMUTABLE, owner }, fromHex("01"))).to.throw(ZenoCodecError);
        expect(() => encodeDeployCall({ upgradePolicy: UpgradePolicy.OWNER_UPGRADEABLE, owner: zeroOwner }, fromHex("01"))).to.throw(ZenoCodecError);
    });
});

describe("the DEPLOY payload as a chunked input", () => {
    const immutable = { upgradePolicy: UpgradePolicy.IMMUTABLE, owner: zeroOwner };
    const PRICE = 7n;
    const OVERHEAD = 64;
    const moduleOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + 5) & 0xff);
    const planOf = (size: number) => settlement.planChunkedInput(prepareDeploy(moduleOf(size), immutable), { znnPerByteOfPayload: PRICE }, 0);

    it("splits into chunks of 15360 bytes with the remainder last", () => {
        expect(settlement.MaxChunkData).to.equal(15360);
        const plan = planOf(40000 - OVERHEAD);
        expect(plan.totalSize).to.equal(40000n);
        expect(plan.chunkCount).to.equal(3);
        expect(plan.chunks.map((chunk) => chunk.data.length)).to.deep.equal([15360, 15360, 9280]);
    });

    it("counts the ceiling of the payload over the chunk size at the boundaries", () => {
        expect(planOf(30720 - OVERHEAD).chunkCount).to.equal(2);
        expect(planOf(30721 - OVERHEAD).chunkCount).to.equal(3);
        expect(planOf(15360 - OVERHEAD).chunkCount).to.equal(1);
    });

    it("hashes every chunk and the whole payload with SHA3-256", () => {
        const payload = prepareDeploy(moduleOf(20000), immutable);
        const plan = settlement.planChunkedInput(payload, { znnPerByteOfPayload: PRICE }, 0);
        expect(plan.payloadHash.toString()).to.equal(hex(sha3_256(payload)));
        expect(plan.chunks.map((chunk) => chunk.chunkHash.toString())).to.deep.equal(
            [payload.slice(0, 15360), payload.slice(15360)].map((data) => hex(sha3_256(data)))
        );
        expect(hex(Buffer.concat(plan.chunks.map((chunk) => chunk.data)))).to.equal(hex(payload));
    });

    it("charges the Finalize fee as the payload size times the per-byte price", () => {
        expect(planOf(40000 - OVERHEAD).fee).to.equal(40000n * PRICE);
    });

    it("starts the chunked input at WASM_DEPLOYER with the plan's size, count and hash", () => {
        const plan = planOf(40000 - OVERHEAD);
        const api = new SettlementApi();
        const start = api.chunkedInputStart(1, WASM_DEPLOYER, 123n, plan.payloadHash, plan.totalSize, plan.chunkCount);
        expect(start.data).to.not.equal(undefined);
        expect(hex(start.data!)).to.include(WASM_DEPLOYER.toString());
        expect(() => api.chunkedInputStart(1, WASM_DEPLOYER, 123n, plan.payloadHash, plan.totalSize, plan.chunkCount - 1)).to.throw(/chunkCount/);
    });
});

describe("the TRANSFER_OWNERSHIP call", () => {
    it("is sent as a plain CallL2 to WASM_DEPLOYER within the call payload bound", () => {
        const payload = encodeTransferOwnershipCall(hash("22"), owner);
        expect(payload.length).to.equal(61);
        expect(payload.length).to.be.at.most(settlement.MaxCallPayload);
        const call = new SettlementApi().callL2(1, WASM_DEPLOYER, 0n, payload);
        const data = hex(call.data!);
        expect(data).to.include(WASM_DEPLOYER.toString());
        expect(data).to.include(hex(payload));
    });

    it("builds its module-level constants without Buffer", () => {
        const source = readFileSync(new URL("../src/runtime/deployer.ts", import.meta.url), "utf8");
        expect(source).to.not.match(/\bBuffer\b/);
    });
});
