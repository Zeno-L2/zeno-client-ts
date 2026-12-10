import { U64_MAX } from "../codec.js";
import { show } from "../format.js";
import type { Tag } from "./types.js";

/** A tag as the gateway reads it: a name, or a batch id as a decimal string. */
export function encodeTag(tag: Tag): string {
    if (typeof tag === "string") return tag;
    return encodeU64(tag, "batch id");
}

/**
 * A u64 request parameter as the gateway reads it: a decimal string.
 * Throws RangeError unless value is an integer from 0 to 2^64 - 1; a
 * number must be a safe integer.
 */
export function encodeU64(value: bigint | number, what: string): string {
    const v = typeof value === "bigint" ? value : Number.isSafeInteger(value) ? BigInt(value) : null;
    if (v === null || v < 0n || v > U64_MAX) throw new RangeError(`${what} ${show(value)} is not a u64`);
    return v.toString();
}
