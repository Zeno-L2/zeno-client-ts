import { Address, Hash } from "znn-typescript-sdk";
import { GatewayVerificationError } from "../gateway/errors.js";
import type { ReadResult } from "../gateway/types.js";
import { requireRecord, toHex } from "../gateway/verify.js";
import { hexToBytes } from "../bytes.js";
import type { ProvenLeaf } from "../gateway/verify.js";
import { l1Caller, smtKey } from "../derive.js";
import type { PathDerivation } from "./registry.js";
import { show } from "../format.js";

// Reserved local keys of a WASM contract, matched exactly.
const CODE_HASH = Uint8Array.of(0x00, 0x01);
const SOURCE_CODE_HASH = Uint8Array.of(0x00, 0x02);
const UPGRADE_POLICY = Uint8Array.of(0x00, 0x03);
const OWNER = Uint8Array.of(0x00, 0x04);
const QUOTA = Uint8Array.of(0x00, 0x05);

interface ContractResult {
    codeHash: string | null;
    sourceCodeHash: string | null;
    upgradePolicy: string | null;
    owner: string | null;
    ownerCaller: string | null;
    quota: { purchased: bigint; used: bigint } | null;
}

function fail(view: string, detail: string): never {
    throw new GatewayVerificationError("zeno_read", "path derivation", `${view}: ${detail}`);
}

const hashLeaf = (view: string, name: string, leaf: ProvenLeaf): string | null => {
    if (leaf.value === null) return null;
    if (leaf.value.length !== 32) fail(view, `the ${name} leaf is ${show(leaf.value.length)} bytes, not 32`);
    return toHex(leaf.value);
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

/** Equal values, or records with the same keys whose values are `===`; what the contract view's leaves give. */
const same = (a: unknown, b: unknown): boolean =>
    a === b || (isRecord(a) && isRecord(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((k) => a[k] === b[k]));

const CONTRACT_KEYS = [CODE_HASH, SOURCE_CODE_HASH, UPGRADE_POLICY, OWNER, QUOTA];

function contractId(view: string, params: Record<string, unknown>): Hash {
    const id = params.contractId;
    if (typeof id !== "string" || !/^[0-9a-fA-F]{64}$/.test(id)) fail(view, "contractId is not 32 bytes of hex");
    return Hash.parse(id);
}

const CONTRACT_RESULT_KEYS = [
    "codeHash", "sourceCodeHash", "upgradePolicy", "owner", "ownerCaller", "quota", "nativeAddress",
];

function exactKeys(view: string, got: Record<string, unknown>, keys: string[]): void {
    for (const key of Object.keys(got)) {
        if (!keys.includes(key)) fail(view, `unexpected key ${show(key)}`);
    }
    for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(got, key)) fail(view, `lacks ${key}`);
    }
}

function contractView(read: ReadResult, leaves: ProvenLeaf[]): ContractResult & { nativeAddress: null } {
    const [codeL, sourceL, policyL, ownerL, quotaL] = leaves;
    const got = requireRecord<ContractResult & { nativeAddress: unknown }>("zeno_read", read.result);
    exactKeys("contract", got as unknown as Record<string, unknown>, CONTRACT_RESULT_KEYS);
    if (got.nativeAddress !== null) {
        fail("contract", `nativeAddress is ${show(got.nativeAddress)}; a WASM contract has none`);
    }

    let policy: string | null = null;
    if (policyL.value !== null) {
        if (policyL.value.length !== 1 || policyL.value[0] > 1) fail("contract", "the UpgradePolicy leaf is not 0 or 1");
        policy = policyL.value[0] === 1 ? "OWNER_UPGRADEABLE" : "IMMUTABLE";
    }
    const codeHash = hashLeaf("contract", "CodeHash", codeL);
    let quota: ContractResult["quota"] = null;
    if (codeHash !== null) {
        quota = { purchased: 0n, used: 0n };
        if (quotaL.value !== null) {
            if (quotaL.value.length !== 16) fail("contract", `the Quota leaf is ${show(quotaL.value.length)} bytes, not 16`);
            const view = new DataView(quotaL.value.buffer, quotaL.value.byteOffset, 16);
            quota = { purchased: view.getBigUint64(0), used: view.getBigUint64(8) };
        }
    }
    const expected: Omit<ContractResult, "owner"> = {
        codeHash,
        sourceCodeHash: hashLeaf("contract", "PreCodeHash", sourceL),
        upgradePolicy: policy,
        ownerCaller: hashLeaf("contract", "Owner", ownerL),
        quota,
    };
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
        if (!same(got[key], expected[key])) {
            fail("contract", `${key} is ${show(got[key])}, the proven leaves give ${show(expected[key])}`);
        }
    }
    // The owner's address comes from the input history, so the proven
    // owner leaf (a caller hash) is what vouches for it.
    if (got.owner !== null) {
        if (expected.ownerCaller === null) fail("contract", "an owner is named but the owner leaf is absent");
        let owner: Address;
        try {
            owner = Address.parse(got.owner);
        } catch {
            fail("contract", "the owner is not an address");
        }
        if (toHex(l1Caller(owner).getBytes()) !== expected.ownerCaller) {
            fail("contract", "the owner address does not hash to the proven owner caller");
        }
    } else if (expected.ownerCaller !== null) {
        fail("contract", "the owner leaf is present but no owner address is named");
    }
    return {
        codeHash: expected.codeHash,
        sourceCodeHash: expected.sourceCodeHash,
        upgradePolicy: expected.upgradePolicy,
        owner: got.owner,
        ownerCaller: expected.ownerCaller,
        quota: expected.quota,
        nativeAddress: null,
    };
}

const storageKey = (params: Record<string, unknown>) =>
    hexToBytes(params.key, "the storage key", (detail) => new GatewayVerificationError("zeno_read", "path derivation", `storage: ${detail}`));

function storageView(read: ReadResult, leaves: ProvenLeaf[]): { present: boolean; value: string | null } {
    const got = requireRecord<{ present: boolean; value: string | null }>("zeno_read", read.result);
    exactKeys("storage", got, ["present", "value"]);
    const leaf = leaves[0];
    const present = leaf.value !== null;
    const value = leaf.value === null ? null : toHex(leaf.value);
    if (got.present !== present || got.value !== value) {
        fail("storage", "the result does not match the proven leaf");
    }
    return { present, value };
}

/** Path derivation of the WASM runtime (`runtimeKind` "WASM"). */
export const wasmPathDerivation: PathDerivation = {
    runtimeKind: "WASM",
    paths(view, params) {
        if (view === "contract") {
            const id = contractId(view, params);
            return CONTRACT_KEYS.map((k) => smtKey(id, k));
        }
        if (view === "storage") return [smtKey(contractId(view, params), storageKey(params))];
        return null;
    },
    verifyView(view, _params, read, leaves) {
        if (view === "contract") return contractView(read, leaves);
        if (view === "storage") return storageView(read, leaves);
        return null;
    },
};
