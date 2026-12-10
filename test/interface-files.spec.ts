import { expect } from "chai";
import { sha3_256 } from "@noble/hashes/sha3";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Address } from "znn-typescript-sdk";
import { ZenoCodecError, parseInterface, prepareCall, zenoSelectorV1 } from "../src/index.js";
import type { ContractInterface } from "../src/index.js";

// Expected values, computed independently of the SDK: file digests with SHA-256, encodings with @noble/hashes sha3_256 and BigInt.asUintN.
const FIXTURE_SHA256: Record<string, string> = {
    "counter.interface.json": "5f2dcc4e1d72cc4636fa294e9083c8b0d02d20bc63bd5d1d936e70583ea8238b",
    "counter-v2.interface.json": "3da8a888fd3ee244f109669f0ea90ac43275b4f891e9769ed3c18626e1e51aec",
    "vault.interface.json": "76184f7bdaf5913fc067cfba9cb3dd18c3327a3e6c7b5c12c474029ff2903915",
    "vault-testhook.interface.json": "94f2688373f5f3d8d42a98827bed4583c576374638b2a75b437df1be80167939",
    "vault-shape.interface.json": "8da0a2e3aec2a7880afc161f1900e5bfff14eb17f887fb62b32f0dca608f94ee",
    "probe.interface.json": "97810ed35379093622b754c553f893edcbb40ee663bab3b69c28c9493a9a2c4a",
    "key-boundary.interface.json": "c1d36c31e74fab13a6daf6da50b91d0316582f0d7afec679fbc412cfaf62e10e",
};
// An asset id is canonical when bytes 0 to 21 are zero.
const ASSET_11 = "00".repeat(22) + "11".repeat(10);
const ASSET_BB = "00".repeat(22) + "bb".repeat(10);
const WITHDRAW_PAYLOAD_PREFIX =
    "24b2e5fc" + ASSET_11 + "00000000000000000000000000000000000000000000000000000000000003e8";
const INCREMENT_RETURN_42 = "000000000000002a";
const INSUFFICIENT_BALANCE_REVERT =
    ASSET_11 +
    "0000000000000000000000000000000000000000000000000000000000000005" +
    "0000000000000000000000000000000000000000000000000000000000000003";
const DEPOSITED_1000_DATA = "00000000000000000000000000000000000000000000000000000000000003e8";
const VAULT_BALANCES_KEY = "dd4ec6c5a1059ab31cf96690f752cbc305f0bf049920b934eacf07aa614a867a";

const read = (file: string) => readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8");
const load = (file: string): ContractInterface => parseInterface(JSON.parse(read(file)));
const fromHex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const clone = (): Doc => structuredClone(JSON.parse(read("vault.interface.json")));

const encoder = zenoSelectorV1;
const RECIPIENT = "z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp";

describe("committed interface files", () => {
    it("accepts every interface file the Rust SDK commits, built or rendered on the host, and returns the object it was given", () => {
        for (const file of Object.keys(FIXTURE_SHA256)) {
            const json = JSON.parse(read(file));
            expect(parseInterface(json), file).to.equal(json);
        }
    });

    it("pins each fixture by its SHA-256", () => {
        for (const [file, digest] of Object.entries(FIXTURE_SHA256)) {
            expect(createHash("sha256").update(read(file)).digest("hex"), file).to.equal(digest);
        }
    });

    it("reads the Rust SDK's key boundary record: 29 and 30-byte keys unhashed, 31 and 32-byte keys hashed", () => {
        const doc = JSON.parse(read("key-boundary.interface.json"));
        expect(parseInterface(doc).storage.map((s) => [s.name, s.hashed])).to.deep.equal([["key_29", false], ["key_30", false], ["key_31", true], ["key_32", true]]);
        for (let i = 0; i < 4; i++) {
            const flipped = structuredClone(doc);
            flipped.storage[i].hashed = !doc.storage[i].hashed;
            expect(() => parseInterface(flipped), `storage[${i}]`).to.throw(ZenoCodecError, new RegExp(`storage\\[${i}\\]\\.hashed: must be ${doc.storage[i].hashed} for this key`));
        }
    });

    describe("rejections", () => {
        const cases: [string, (doc: Doc) => void, RegExp][] = [
            ["an i256 storage value", (d) => { d.storage[0].value = "i256"; }, /storage\[0\]\.value/],
            ["a wrong selector", (d) => { d.methods[0].selector = "00000000"; }, /methods\[0\]\.selector/],
            ["a wrong topic", (d) => { d.events[0].topic = "00".repeat(32); }, /events\[0\]\.topic/],
            [
                "four indexed fields",
                (d) => {
                    d.events[0].fields = ["a", "b", "c", "d"].map((name) => ({ name, type: "hash", indexed: true }));
                },
                /events\[0\]\.fields/,
            ],
            ["namespace 0x00", (d) => { d.storage[0].namespace = "0x00"; }, /storage\[0\]\.namespace/],
            ["a missing on_deposit", (d) => { delete d.on_deposit; }, /on_deposit/],
            ["a field without a type", (d) => { delete d.events[0].fields[2].type; }, /events\[0\]\.fields\[2\]\.type/],
            ["a key field without a name", (d) => { delete d.storage[0].key[0].name; }, /storage\[0\]\.key\[0\]\.name/],
            ["a null method", (d) => { d.methods[0] = null; }, /methods\[0\]: must be an object/],
            ["a duplicate event field name", (d) => { d.events[0].fields[1].name = "account"; }, /events\[0\]\.fields\[1\]\.name: duplicate name "account"/],
            ["a __proto__ method input", (d) => { d.methods[0].inputs[0].name = "__proto__"; }, /methods\[0\]\.inputs\[0\]\.name: reserved name/],
            ["a duplicate error field name", (d) => { d.errors[0].fields[1].name = "asset"; }, /errors\[0\]\.fields\[1\]\.name: duplicate name "asset"/],
            [
                "an indexed u128 field",
                (d) => { d.events[0].fields[0].type = "u128"; },
                /events\[0\]\.fields\[0\]\.type: an indexed field must be hash, assetId, bytes32 or u256/,
            ],
            ["a hashed flag that contradicts the key", (d) => { d.storage[0].hashed = false; }, /storage\[0\]\.hashed/],
        ];
        for (const [title, mutate, pattern] of cases) {
            it(`names the path for ${title}`, () => {
                const doc = clone();
                mutate(doc);
                expect(() => parseInterface(doc)).to.throw(ZenoCodecError, pattern);
            });
        }
    });

    describe("duplicates", () => {
        const cases: [string, string, string, RegExp][] = [
            ["selector", "methods", "selector", /methods\[\d+\]\.selector: duplicate selector/],
            ["error code", "errors", "code", /errors\[\d+\]\.code: duplicate code/],
            ["storage namespace", "storage", "namespace", /storage\[\d+\]\.namespace: duplicate namespace/],
            ["event name", "events", "name", /events\[\d+\]\.name: duplicate name/],
        ];
        for (const [title, list, field, pattern] of cases) {
            it(`refuses a repeated ${title}`, () => {
                const doc = clone();
                doc[list].push(structuredClone(doc[list][0]));
                if (field === "selector") doc[list][0][field] = doc[list][0][field].toUpperCase();
                expect(() => parseInterface(doc)).to.throw(ZenoCodecError, pattern);
            });
        }
    });

    it("compares namespaces without case and event names with case", () => {
        const upper = clone();
        upper.storage.push({ ...structuredClone(upper.storage[0]), name: "other", namespace: "0xAB" });
        upper.storage.push({ ...structuredClone(upper.storage[0]), name: "again", namespace: "0xab" });
        expect(() => parseInterface(upper)).to.throw(ZenoCodecError, /storage\[\d+\]\.namespace: duplicate namespace/);

        const doc = clone();
        const event = (name: string) => ({
            ...structuredClone(doc.events[0]), name, topic: Buffer.from(sha3_256(utf8(name))).toString("hex"),
        });
        doc.events = [event("Deposited"), event("deposited")];
        expect(() => parseInterface(doc)).to.not.throw();
    });

    it("refuses list and tuple types", () => {
        for (const type of ["list<u8>", "(u8,u8)"]) {
            const doc = clone();
            doc.storage[0].value = type;
            expect(() => parseInterface(doc), type).to.throw(ZenoCodecError, /storage\[0\]\.value/);
        }
    });

    it("carries selectors and topics that equal SHA3-256 prefixes of the names", () => {
        for (const file of Object.keys(FIXTURE_SHA256)) {
            const doc = load(file);
            for (const m of doc.methods) expect(m.selector, `${file} ${m.name}`).to.equal(hex(sha3_256(utf8(m.name)).slice(0, 4)));
            for (const e of doc.events) expect(e.topic, `${file} ${e.name}`).to.equal(hex(sha3_256(utf8(e.name))));
        }
    });

    it("encodes the reference vault withdraw payload", () => {
        const vault = load("vault.interface.json");
        const payload = prepareCall(vault, "withdraw", [ASSET_11, 1000n, RECIPIENT]);
        expect(hex(payload)).to.equal(WITHDRAW_PAYLOAD_PREFIX + hex(Address.parse(RECIPIENT).getBytes()));
        expect(() => prepareCall(vault, "withdraw", ["11".repeat(32), 1000n, RECIPIENT])).to.throw(ZenoCodecError);
    });

    it("decodes the counter-v2 increment return and rejects extra bytes", () => {
        const counter = load("counter-v2.interface.json");
        expect(encoder.decodeReturn(counter, "increment", fromHex(INCREMENT_RETURN_42))).to.deep.equal({ count: 42n });
        expect(() => encoder.decodeReturn(counter, "increment", fromHex(INCREMENT_RETURN_42 + "00"))).to.throw(ZenoCodecError);
    });

    it("decodes the reference vault events", () => {
        const vault = load("vault.interface.json");
        const deposited = vault.events[0].topic;
        const decoded = encoder.decodeEvent(vault, [deposited, "aa".repeat(32), ASSET_BB], fromHex(DEPOSITED_1000_DATA));
        expect(decoded).to.deep.equal({
            name: "Deposited",
            fields: { account: "aa".repeat(32), asset: ASSET_BB, amount: 1000n },
        });
        const withdrawn = vault.events[1].topic;
        const data = fromHex(DEPOSITED_1000_DATA + hex(Address.parse(RECIPIENT).getBytes()));
        const out = encoder.decodeEvent(vault, [withdrawn, "aa".repeat(32), ASSET_BB], data);
        expect(out?.fields.l1_recipient).to.equal(RECIPIENT);
        expect(() => encoder.decodeEvent(vault, [deposited, "aa".repeat(32)], fromHex(DEPOSITED_1000_DATA))).to.throw(ZenoCodecError);
    });

    it("names the reference vault and counter errors", () => {
        const vault = load("vault.interface.json");
        expect(encoder.decodeError(vault, 1, fromHex(INSUFFICIENT_BALANCE_REVERT))).to.deep.equal({
            code: 1,
            name: "InsufficientBalance",
            fields: { asset: ASSET_11, requested: 5n, available: 3n },
        });
        expect(encoder.decodeError(vault, -9, new Uint8Array(0)).name).to.equal("InvalidRecipient");
        expect(encoder.decodeError(vault, -3, new Uint8Array(0)).name).to.equal("SDK failure -3");
        expect(encoder.decodeError(load("counter.interface.json"), -3, new Uint8Array(0)).name).to.equal("NoDepositHandler");
    });

    it("derives storage keys for the counter and the reference vault", () => {
        expect(hex(encoder.storageKey(load("counter.interface.json"), "count"))).to.equal("01");
        const vault = load("vault.interface.json");
        expect(hex(encoder.storageKey(vault, "balances", ["aa".repeat(32), ASSET_BB]))).to.equal(VAULT_BALANCES_KEY);
        expect(encoder.decodeStorageValue(vault, "balances", fromHex(DEPOSITED_1000_DATA))).to.equal(1000n);
    });
});

describe("interface file validation edges", () => {
    for (const [title, input] of [["a string", "x"], ["a number", 1], ["a list", []], ["undefined", undefined]] as const) {
        it(`rejects ${title} as not an object`, () => {
            expect(() => parseInterface(input)).to.throw(ZenoCodecError, /not an object/);
        });
    }

    it("rejects a null field entry and a field list that is not a list, never with a bare TypeError", () => {
        const nullField = clone();
        nullField.methods[0].inputs[0] = null;
        expect(() => parseInterface(nullField)).to.throw(ZenoCodecError, /methods\[0\]\.inputs\[0\]: must be an object/);
        const notList = clone();
        notList.methods[0].outputs = "u64";
        expect(() => parseInterface(notList)).to.throw(ZenoCodecError, /methods\[0\]\.outputs: must be a list/);
        const keyNotList = clone();
        keyNotList.storage[0].key = {};
        expect(() => parseInterface(keyNotList)).to.throw(ZenoCodecError, /storage\[0\]\.key: must be a list/);
    });

    describe("the hashed flag follows the 30-byte key rule", () => {
        const withKey = (types: string[], hashed: boolean): Doc => {
            const doc = clone();
            doc.storage[0].key = types.map((type, i) => ({ name: `k${i}`, type }));
            doc.storage[0].hashed = hashed;
            return doc;
        };
        // The Rust rule is MAX_UNHASHED = 30 (storage.rs), applied as
        // hashed == (map && width > MAX_UNHASHED) (interface.rs).
        // key-boundary.interface.json is the Rust-produced record of
        // the 29, 30, 31 and 32-byte shapes. The cases below mirror it
        // and the interface.rs bytes30 and bytes31 tests.
        const cases: [string, string[], boolean][] = [
            ["a 29-byte key", ["l1Address", "u64", "u8"], false],
            ["a 30-byte key", ["l1Address", "u64", "u16"], false],
            ["a 31-byte key", ["l1Address", "u64", "u16", "u8"], true],
            ["a bytes30 key", ["bytes30"], false],
            ["a bytes31 key", ["bytes31"], true],
            ["an assetId key", ["assetId"], true],
            ["fixed fields summing to 30 bytes", ["u128", "u64", "u32", "u16"], false],
            ["fixed fields summing to 31 bytes", ["u128", "u64", "u32", "u16", "u8"], true],
            ["a bytes key", ["bytes"], true],
        ];
        for (const [title, types, mustHash] of cases) {
            it(`accepts hashed ${mustHash} and rejects hashed ${!mustHash} for ${title}`, () => {
                expect(() => parseInterface(withKey(types, mustHash))).to.not.throw();
                expect(() => parseInterface(withKey(types, !mustHash))).to.throw(
                    ZenoCodecError,
                    new RegExp(`storage\\[0\\]\\.hashed: must be ${mustHash} for this key`),
                );
            });
        }
    });
});
