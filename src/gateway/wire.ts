import { U64_MAX } from "../codec.js";
import { bounded, show } from "../format.js";
import { GatewayVerificationError } from "./errors.js";

/** The result keys whose value is a u64: a decimal string on the wire, a bigint in the client. */
export const U64_KEYS: ReadonlySet<string> = new Set([
    "batchId", "firstInputSeq", "lastInputSeq", "inconsistentAt", "globalInputIndex", "inputIndex", "gasUsed",
    "momentumHeight", "momentumTime", "plasmaLimit", "totalSize", "bytes", "purchased", "used",
]);

const MAX_DEPTH = 32;
const U64_DIGITS = 20;

/** A canonical decimal integer: no sign, no leading zero, no exponent. */
export const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

/**
 * The gateway's result with every value under a u64 key decoded: a
 * decimal string with no sign, no leading zero and no exponent, at
 * most 2^64 - 1, becomes a bigint, and null stays null. Any other
 * value under such a key, a JSON number included, fails the
 * `result structure` check of `method`. Every other value is returned
 * as sent. Records and lists are copied; a result nested deeper than
 * 32 levels fails the same check.
 */
export function decodeU64s(method: string, result: unknown): unknown {
    const fail = (detail: string) => new GatewayVerificationError(method, "result structure", detail);

    const u64 = (value: unknown, path: string): bigint | null => {
        if (value === null) return null;
        if (typeof value === "string" && value.length <= U64_DIGITS && DECIMAL.test(value)) {
            const n = BigInt(value);
            if (n <= U64_MAX) return n;
        }
        throw fail(`${bounded(path)} ${show(value)} is not a u64 decimal string`);
    };

    const walk = (value: unknown, path: string, depth: number): unknown => {
        if (typeof value !== "object" || value === null) return value;
        if (depth > MAX_DEPTH) throw fail(`the result is nested deeper than ${MAX_DEPTH} levels`);
        if (Array.isArray(value)) return value.map((item, i) => walk(item, `${path}[${i}]`, depth + 1));
        const record = value as Record<string, unknown>;
        return Object.fromEntries(
            Object.keys(record).map((key) => {
                const at = path === "" ? key : `${path}.${key}`;
                return [key, U64_KEYS.has(key) ? u64(record[key], at) : walk(record[key], at, depth + 1)];
            })
        );
    };

    return walk(result, "", 0);
}
