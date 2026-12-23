import type { Client } from "znn-typescript-sdk";
import { MESSAGE_LIMIT, bounded } from "../format.js";
import { GatewayBusyError, GatewayProtocolError, GatewayUnreachableError, ResponseSizeError } from "./errors.js";
import { checkMaxSize, checkTimeout } from "./limits.js";
import { replyError } from "./reply.js";

/** The most bytes one gateway response may hold: 64 MiB. */
export const DEFAULT_MAX_RESPONSE_SIZE = 64 * 1024 * 1024;

/** How long one gateway request, or a WebSocket open, may take: 30 s. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** The body of the HTTP 503 the gateway sends when it serves as many requests at once as it allows. */
const BUSY = "too many requests in flight";

/** The longest wait before each further attempt at a request a busy gateway turned away, in ms. */
const BUSY_WAITS_MS: readonly number[] = [100, 200, 400, 800, 1_600];

type Fetch = (input: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: "error" }) => Promise<Response>;

/**
 * JSON-RPC over HTTP that refuses a response over `maxResponseSize`
 * bytes. It checks `Content-Length` first, then counts the bytes of the
 * body as they arrive and aborts the request once the count passes the
 * limit, so a larger body is never held in memory. A request, body
 * read included, ends after `timeoutMs`. A redirect fails the request.
 *
 * A busy gateway turns a request away without running it. The client
 * sends it again after each of `busyWaitsMs`, shortened by a random part
 * of up to a half so that a burst spreads out, all within `timeoutMs`.
 */
export class HttpClient implements Client {
    private nextId = 1;

    constructor(
        private readonly url: string,
        private readonly maxResponseSize: number = DEFAULT_MAX_RESPONSE_SIZE,
        private readonly fetchImpl: Fetch = (input, init) => globalThis.fetch(input, init),
        private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
        private readonly busyWaitsMs: readonly number[] = BUSY_WAITS_MS
    ) {
        checkMaxSize(maxResponseSize);
        checkTimeout(timeoutMs);
    }

    async sendRequest(method: string, parameters: unknown[] = []): Promise<unknown> {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), this.timeoutMs);
        try {
            for (const wait of this.busyWaitsMs) {
                try {
                    return await this.exchange(method, parameters, abort);
                } catch (error) {
                    if (!(error instanceof GatewayBusyError)) throw error;
                }
                await pause(wait * (0.5 + Math.random() / 2), abort.signal);
            }
            return await this.exchange(method, parameters, abort);
        } catch (error) {
            if (abort.signal.aborted && !(error instanceof ResponseSizeError)) {
                throw new GatewayProtocolError(`${method}: the gateway did not answer within ${this.timeoutMs} ms`);
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    private async exchange(method: string, parameters: unknown[], abort: AbortController): Promise<unknown> {
        const id = this.nextId++;
        const init = {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id, method, params: parameters }),
            signal: abort.signal,
            redirect: "error" as const,
        };
        const response = await this.fetchImpl(this.url, init).catch((error: unknown) => {
            // sendRequest names the time limit instead when that ended the request.
            throw new GatewayUnreachableError(originOf(this.url), reasonOf(error, this.url));
        });
        const text = await this.readBounded(method, response, abort);
        if (response.status === 503 && text.trim() === BUSY) throw new GatewayBusyError(method);

        let reply: { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown } | null = null;
        try {
            reply = JSON.parse(text);
        } catch {
            // Reported below with the HTTP status.
        }
        if (reply === null || typeof reply !== "object" || Array.isArray(reply)) {
            throw new GatewayProtocolError(`the gateway answered HTTP ${response.status} with a body that is not a JSON-RPC reply`);
        }
        if (reply.jsonrpc !== "2.0" || reply.id !== id) {
            throw new GatewayProtocolError(`${method}: the reply's jsonrpc or id is not the request's`);
        }
        const error = replyError(reply);
        if (error) throw error;
        return reply.result;
    }

    private async readBounded(method: string, response: Response, abort: AbortController): Promise<string> {
        const limit = this.maxResponseSize;
        const refuse = async (reader?: ReadableStreamDefaultReader<Uint8Array>): Promise<never> => {
            await reader?.cancel().catch(() => undefined);
            abort.abort();
            throw new ResponseSizeError(method, limit);
        };

        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > limit) {
            await response.body?.cancel().catch(() => undefined);
            return refuse();
        }
        if (!response.body) return "";

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > limit) return refuse(reader);
            chunks.push(value);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
    }
}

/** The parts of `url`, or null when it does not parse. */
export function partsOf(url: string): URL | null {
    try {
        return new URL(url);
    } catch {
        return null;
    }
}

/** The scheme, host and port of `url`: its path or user info may hold a secret. */
const originOf = (url: string): string => partsOf(url)?.origin ?? "its URL";

/**
 * Why a fetch of `url` failed. Node names the cause, a browser gives
 * only its own text. Where that repeats the URL, the origin stands for
 * it.
 */
function reasonOf(error: unknown, url: string): string {
    const { message, cause } = (error ?? {}) as { message?: unknown; cause?: { code?: unknown; message?: unknown } };
    let text = String(cause?.code ?? cause?.message ?? message ?? "no reason given");
    for (const form of [url, partsOf(url)?.href ?? url]) text = text.split(form).join(originOf(url));
    return bounded(text, MESSAGE_LIMIT);
}

/** Waits `ms`. Rejects at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, ms);
        signal.addEventListener("abort", stop, { once: true });
    });
}
