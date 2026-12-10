import { hexToBytes } from "../bytes.js";
import { sha3 } from "../derive.js";
import { GatewayVerificationError, UnsupportedProfileError } from "./errors.js";
import type { GatewayClient } from "./client.js";
import type { RootChecked } from "./verify.js";
import { requireRecord, toHex } from "./verify.js";
import type { Hex, ProfileInfo, ReadAnswer, Tag } from "./types.js";
import { show } from "../format.js";
import type { ContractInterface } from "../interface/types.js";

export const CONTRACTS_PROFILE = "contracts/1";

/** The flags of the `contracts/1` profile. A flag the domain does not set is false. */
export interface ContractFeatures {
    upgrade: boolean;
    ownershipTransfer: boolean;
    storageQuota: boolean;
    payableCalls: boolean;
    deposits: boolean;
    nativeAddresses: boolean;
}

export interface ContractView {
    codeHash: Hex | null;
    sourceCodeHash: Hex | null;
    upgradePolicy: "IMMUTABLE" | "OWNER_UPGRADEABLE" | null;
    owner: string | null;
    ownerCaller: Hex | null;
    quota: { purchased: bigint; used: bigint } | null;
    nativeAddress: string | null;
}

export interface StorageView {
    present: boolean;
    value: Hex | null;
}

export interface DeployedContract {
    contractId: Hex;
    sendHash: Hex;
    globalInputIndex: bigint;
    batchId: bigint;
}

export interface DeployerView {
    contracts: DeployedContract[];
    nextCursor: Hex | null;
}

export interface ModuleView {
    sourceCodeHash: Hex;
    module: Hex;
}

/**
 * A module the client checked against its hash. The batch is
 * Settlement's only when the root was checked against Settlement;
 * otherwise it is the gateway's and sits under `unverified`.
 */
export type ModuleAnswer =
    | { sourceCodeHash: Hex; module: Uint8Array; batchId: bigint }
    | { sourceCodeHash: Hex; module: Uint8Array; unverified: { batchId: bigint } };

/**
 * Typed helpers for the `contracts/1` profile. Code written against it
 * works for every runtime that implements it. `features` and
 * `interfaceEncodings` are the gateway's description, unverified.
 */
export class ContractsProfile {
    readonly features: ContractFeatures;

    constructor(
        private readonly gateway: GatewayClient,
        readonly domainId: number,
        profile: ProfileInfo
    ) {
        const f = requireRecord<ProfileInfo["features"]>("zeno_chainInfo", profile.features, "the profile features");
        this.features = {
            upgrade: f.upgrade === true,
            ownershipTransfer: f.ownershipTransfer === true,
            storageQuota: f.storageQuota === true,
            payableCalls: f.payableCalls === true,
            deposits: f.deposits === true,
            nativeAddresses: f.nativeAddresses === true,
        };
        if (!Array.isArray(profile.interfaceEncodings) || profile.interfaceEncodings.some((e) => typeof e !== "string")) {
            throw new GatewayVerificationError("zeno_chainInfo", "result structure", "interfaceEncodings is not a list of strings");
        }
        this.interfaceEncodings = profile.interfaceEncodings;
    }

    /** The `interfaceEncodings` the domain accepts. */
    readonly interfaceEncodings: string[];

    contract(contractId: Hex, tag?: Tag): Promise<RootChecked<ReadAnswer<ContractView>>> {
        return this.gateway.read<ContractView>(this.domainId, "contract", { contractId }, tag);
    }

    /** Reads one storage key. `key` is up to 32 bytes of hex. */
    storage(contractId: Hex, key: Hex, tag?: Tag) {
        return this.gateway.read<StorageView>(this.domainId, "storage", { contractId, key }, tag);
    }

    /** Lists the contracts an L1 address deployed, newest first. Index data: it carries no state proof. */
    contractsByDeployer(address: string, cursor?: Hex, tag?: Tag) {
        const params: Record<string, unknown> = { address };
        if (cursor !== undefined) params.cursor = cursor;
        return this.gateway.read<DeployerView>(this.domainId, "contractsByDeployer", params, tag);
    }

    /**
     * Throws `GatewayVerificationError` unless the contract's
     * `sourceCodeHash`, proven against the root Settlement accepted, is
     * `iface.code_hash`. The binding holds at the batch it checked: an
     * upgrade of an `OWNER_UPGRADEABLE` contract after that batch voids
     * it, so check again before each call you sign.
     */
    async checkInterface(contractId: Hex, iface: ContractInterface, tag?: Tag): Promise<void> {
        const read = await this.contract(contractId, tag);
        const fail = (detail: string) => new GatewayVerificationError("zeno_read", "interface binding", detail);
        if (!read.check.rootChecked || !read.check.pathsChecked || "unverified" in read) {
            throw fail("the contract view is not checked against Settlement's root");
        }
        const sourceCodeHash = read.result?.sourceCodeHash ?? null;
        if (sourceCodeHash === null) throw fail(`no contract at ${show(contractId)}`);
        if (sourceCodeHash !== iface.code_hash.toLowerCase()) {
            throw fail(`the contract's source code hash is not the interface file's code_hash`);
        }
    }

    /**
     * Fetches a deployed module by its as-deployed `sourceCodeHash` and
     * checks `SHA3-256(module)` against it. It does not prove that any
     * contract in the domain runs the module.
     */
    async module(sourceCodeHash: Hex, tag?: Tag): Promise<ModuleAnswer> {
        const read = await this.gateway.read<ModuleView>(this.domainId, "module", { sourceCodeHash }, tag);
        const answer = "unverified" in read ? read.unverified : read;
        const result = requireRecord<ModuleView>("zeno_read", answer.unproven);
        const bytes = hexToBytes(result.module, "the module", (detail) => new GatewayVerificationError("zeno_read", "module hash", detail));
        if (toHex(sha3(bytes)) !== sourceCodeHash.toLowerCase() || result.sourceCodeHash !== sourceCodeHash.toLowerCase()) {
            throw new GatewayVerificationError("zeno_read", "module hash", `the module does not hash to ${show(sourceCodeHash)}`);
        }
        if ("unverified" in read) {
            return { sourceCodeHash: result.sourceCodeHash, module: bytes, unverified: { batchId: answer.batchId } };
        }
        return { sourceCodeHash: result.sourceCodeHash, module: bytes, batchId: answer.batchId };
    }

    /** The `contractId` whose native form is `address`. Only when the domain sets `nativeAddresses`. */
    resolveNativeAddress(address: string, tag?: Tag) {
        this.requireNative();
        return this.gateway.read<{ contractId: Hex | null }>(this.domainId, "resolveNativeAddress", { address }, tag);
    }

    /** The canonical `caller` of an L1 address and its native form. Only when the domain sets `nativeAddresses`. */
    nativeCaller(l1Address: string, tag?: Tag) {
        this.requireNative();
        return this.gateway.read<{ caller: Hex; nativeAddress: string }>(this.domainId, "nativeCaller", { l1Address }, tag);
    }

    private requireNative(): void {
        if (!this.features.nativeAddresses) {
            throw new UnsupportedProfileError(`${CONTRACTS_PROFILE} nativeAddresses`, this.domainId);
        }
    }
}

/** Throws `UnsupportedProfileError` when the domain does not implement `contracts/1`. */
export async function contractsProfile(gateway: GatewayClient, domainId: number): Promise<ContractsProfile> {
    const info = (await gateway.info(domainId)).unverified;
    if (!Array.isArray(info.profiles)) {
        throw new GatewayVerificationError("zeno_chainInfo", "result structure", "profiles is not a list");
    }
    const profile = info.profiles.find((p) => requireRecord<ProfileInfo>("zeno_chainInfo", p, "a profile").name === CONTRACTS_PROFILE);
    if (!profile) throw new UnsupportedProfileError(CONTRACTS_PROFILE, domainId);
    return new ContractsProfile(gateway, domainId, profile);
}
