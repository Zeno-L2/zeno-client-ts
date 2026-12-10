import { expect } from "chai";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ZenoCodecError, ZenoReader, ZenoWriter } from "../src/index.js";
import { decodeValue, encodeValue, parseType } from "../src/interface/value.js";

const CODEC_VECTORS_SHA256 = "0a0e9b8f6c4276f5ef9e17cb3d6164addccfb7893c52b26239a8d434471d994e";
const source = readFileSync(new URL("./fixtures/codec-vectors.jsonl", import.meta.url), "utf8");

interface Line {
    n: number;
    t: string;
    rust: string;
    in: string;
    ok: boolean;
    re: string | null;
}

const lines: Line[] = source
    .split("\n")
    .map((text, i) => ({ text, n: i + 1 }))
    .filter(({ text }) => text.trim() !== "")
    .map(({ text, n }) => ({ n, ...JSON.parse(text) }));

const types = [...new Set(lines.map((line) => line.t))];

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

// Returns the re-encoded hex of an accepted input, or null when the
// decoder refuses it with a ZenoCodecError.
function roundTrip(line: Line): string | null {
    const spec = parseType(line.t);
    let value;
    try {
        const reader = new ZenoReader(Uint8Array.from(Buffer.from(line.in, "hex")));
        value = decodeValue(reader, spec);
        reader.end();
    } catch (error) {
        if (error instanceof ZenoCodecError) return null;
        throw error;
    }
    const writer = new ZenoWriter();
    encodeValue(writer, spec, value);
    return hex(writer.finish());
}

describe("codec-vectors", () => {
    it("is the vendored copy of the Rust codec vectors", () => {
        expect(createHash("sha256").update(source).digest("hex")).to.equal(CODEC_VECTORS_SHA256);
    });

    for (const t of types) {
        it(t, () => {
            for (const line of lines.filter((l) => l.t === t)) {
                const reencoded = roundTrip(line);
                expect(reencoded !== null, `line ${line.n}: accepted`).to.equal(line.ok);
                if (reencoded !== null) expect(reencoded, `line ${line.n}: re-encoded`).to.equal(line.re);
            }
        });
    }
});
