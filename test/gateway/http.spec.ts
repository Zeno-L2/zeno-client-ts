import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "chai";
import {
    GatewayBusyError,
    GatewayClient,
    GatewayProtocolError,
    GatewayUnreachableError,
    GatewayVerificationError,
    NotFoundError,
    ResponseSizeError,
} from "../../src/index.js";
import { HttpClient } from "../../src/gateway/http.js";

const LIMIT = 10_000;
const CHUNK = 1_000;

interface Stream {
    pulled: number;
    cancelled: boolean;
    aborted: boolean;
    fetch: ConstructorParameters<typeof HttpClient>[2];
}

/** A fetch whose body yields `chunks` chunks of CHUNK bytes, one per read, and reports what the reader took. */
function streaming(chunks: number, headers: Record<string, string> = {}, prefix = '{"jsonrpc":"2.0","id":1,"result":"'): Stream {
    const state = { pulled: 0, cancelled: false, aborted: false } as Stream;
    let sent = 0;
    state.fetch = async (_url, init) => {
        init.signal.addEventListener("abort", () => (state.aborted = true));
        const body = new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    if (sent >= chunks) {
                        controller.close();
                        return;
                    }
                    const text = (sent === 0 ? prefix : "") + "x".repeat(CHUNK);
                    sent++;
                    state.pulled += CHUNK;
                    controller.enqueue(new TextEncoder().encode(text.slice(0, CHUNK)));
                },
                cancel() {
                    state.cancelled = true;
                },
            },
            { highWaterMark: 0 }
        );
        return new Response(body, { headers });
    };
    return state;
}

describe("the gateway HTTP response size limit", () => {
    it("stops reading a body that streams past the limit", async () => {
        const stream = streaming(1_000_000);
        const client = new HttpClient("http://gateway", LIMIT, stream.fetch);
        let error: unknown;
        try {
            await client.sendRequest("zeno_getHead", [1]);
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(ResponseSizeError);
        expect((error as ResponseSizeError).limit).to.equal(LIMIT);
        expect(stream.cancelled).to.equal(true);
        expect(stream.aborted).to.equal(true);
        expect(stream.pulled).to.be.at.most(LIMIT + CHUNK);
    });

    it("refuses a Content-Length over the limit without reading the body", async () => {
        const stream = streaming(1_000_000, { "content-length": String(LIMIT + 1) });
        const client = new HttpClient("http://gateway", LIMIT, stream.fetch);
        let error: unknown;
        try {
            await client.sendRequest("zeno_getHead", [1]);
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(ResponseSizeError);
        expect(stream.cancelled).to.equal(true);
        expect(stream.pulled).to.equal(0);
    });

    it("stops a body that is larger than its Content-Length says", async () => {
        const stream = streaming(1_000_000, { "content-length": "100" });
        const client = new HttpClient("http://gateway", LIMIT, stream.fetch);
        let error: unknown;
        try {
            await client.sendRequest("zeno_getHead", [1]);
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(ResponseSizeError);
        expect(stream.cancelled).to.equal(true);
        expect(stream.pulled).to.be.at.most(LIMIT + CHUNK);
    });

    it("returns a result within the limit", async () => {
        const body = '{"jsonrpc":"2.0","id":1,"result":{"status":"OK"}}';
        const client = new HttpClient("http://gateway", LIMIT, async () => new Response(body));
        expect(await client.sendRequest("zeno_getHead", [1])).to.deep.equal({ status: "OK" });
    });

    it("throws a JSON-RPC error with its code", async () => {
        const body = '{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"unknown domain"}}';
        const client = new HttpClient("http://gateway", LIMIT, async () => new Response(body, { status: 400 }));
        let error: unknown;
        try {
            await client.sendRequest("zeno_getHead", [1]);
        } catch (e) {
            error = e;
        }
        expect((error as { code: number }).code).to.equal(-32001);
    });

    it("refuses an oversized response from a real server through connect", async () => {
        const server = createServer((req, res) => {
            req.resume();
            res.setHeader("Content-Type", "application/json");
            res.write('{"jsonrpc":"2.0","id":1,"result":"');
            const timer = setInterval(() => res.write("x".repeat(CHUNK)), 1);
            res.on("close", () => clearInterval(timer));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        const client = await GatewayClient.connect(`http://127.0.0.1:${port}`, { maxResponseSize: LIMIT });
        try {
            let error: unknown;
            try {
                await client.getHead(1);
            } catch (e) {
                error = e;
            }
            expect(error).to.be.instanceOf(ResponseSizeError);
        } finally {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    });
});

describe("the gateway HTTP transport against a hostile server", function () {
    this.timeout(8_000);

    async function serve(handler: Parameters<typeof createServer>[1]) {
        const server = createServer(handler);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        return {
            url: `http://127.0.0.1:${port}`,
            close: async () => {
                server.closeAllConnections();
                await new Promise((resolve) => server.close(resolve));
            },
        };
    }
    const fail = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error);

    it("ends a request whose body never finishes", async () => {
        const server = await serve((req, res) => {
            req.resume();
            res.write('{"jsonrpc":"2.0","id":1,"result":"');
        });
        const client = await GatewayClient.connect(server.url, { timeoutMs: 300 });
        try {
            const error = await fail(client.getHead(1));
            expect(error!.name).to.equal("GatewayProtocolError");
        } finally {
            await server.close();
        }
    });

    it("fails a JSON array body", async () => {
        for (const body of ["[]", '[{"jsonrpc":"2.0","id":1,"result":1}]']) {
            const client = new HttpClient("http://gateway", LIMIT, async () => new Response(body));
            expect(await fail(client.sendRequest("zeno_getHead", [1]))).to.be.instanceOf(Error);
        }
    });

    it("ends a request that gets no response", async () => {
        const server = await serve((req) => {
            req.resume();
        });
        const client = await GatewayClient.connect(server.url, { timeoutMs: 300 });
        try {
            expect((await fail(client.getHead(1)))!.name).to.equal("GatewayProtocolError");
        } finally {
            await server.close();
        }
    });

    it("does not follow a redirect", async () => {
        let followed = false;
        const target = await serve((req, res) => {
            followed = true;
            req.resume();
            res.end('{"jsonrpc":"2.0","id":1,"result":"redirected"}');
        });
        const server = await serve((req, res) => {
            req.resume();
            res.writeHead(307, { Location: target.url }).end();
        });
        const client = await GatewayClient.connect(server.url);
        try {
            expect(await fail(client.getHead(1))).to.be.instanceOf(Error);
            expect(followed).to.equal(false);
        } finally {
            await server.close();
            await target.close();
        }
    });

    it("bounds a long error message with no code and survives an object message", async () => {
        const bodies = [
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "x".repeat(100_000) } }),
            '{"jsonrpc":"2.0","id":1,"error":{"message":{"toString":1,"valueOf":1}}}',
        ];
        let next = 0;
        const server = await serve((req, res) => {
            req.resume();
            res.end(bodies[next++]);
        });
        const client = await GatewayClient.connect(server.url);
        try {
            const long = await fail(client.getHead(1));
            expect(long!.message.length).to.be.at.most(512);
            const object = await fail(client.getHead(1));
            expect(object).to.be.instanceOf(Error);
            expect(object).to.not.be.instanceOf(TypeError);
        } finally {
            await server.close();
        }
    });
});

describe("the gateway HTTP reply binding", () => {
    const fail = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error);
    const replying = (body: string) => new HttpClient("http://gateway", LIMIT, async () => new Response(body));

    it("refuses a reply with another id or jsonrpc", async () => {
        for (const body of [
            '{"jsonrpc":"2.0","id":2,"result":1}',
            '{"jsonrpc":"2.0","id":"1","result":1}',
            '{"jsonrpc":"2.0","result":1}',
            '{"jsonrpc":"1.0","id":1,"result":1}',
        ]) {
            expect(await fail(replying(body).sendRequest("zeno_getHead", [1])), body).to.be.instanceOf(GatewayProtocolError);
        }
    });

    it("reports a non-JSON body as a protocol error", async () => {
        expect(await fail(replying("not json").sendRequest("zeno_getHead", [1]))).to.be.instanceOf(GatewayProtocolError);
    });

    it("reports an oversized body as a protocol error", async () => {
        const stream = streaming(1_000_000);
        const error = await fail(new HttpClient("http://gateway", LIMIT, stream.fetch).sendRequest("zeno_getHead", [1]));
        expect(error).to.be.instanceOf(ResponseSizeError);
        expect(error).to.be.instanceOf(GatewayProtocolError);
        expect(error).to.not.be.instanceOf(GatewayVerificationError);
        expect((error as ResponseSizeError).limit).to.equal(LIMIT);
    });

    it("refuses a maxResponseSize that is not a safe integer of at least 1", () => {
        for (const bad of [Infinity, NaN, 1.5, 2 ** 53, 0, -1]) {
            expect(() => new HttpClient("http://gateway", bad), String(bad)).to.throw(RangeError);
        }
        for (const good of [1, Number.MAX_SAFE_INTEGER]) {
            expect(() => new HttpClient("http://gateway", good), String(good)).to.not.throw();
        }
    });

    it("keeps 512 characters of a gateway message and shows its data", async () => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32004, message: "m".repeat(1_000), data: { a: 1 } } });
        const error = (await fail(replying(body).sendRequest("zeno_getHead", [1]))) as Error & { data?: unknown };
        expect(error.message.length).to.equal(512);
        expect(error.message.endsWith("...")).to.equal(true);
        expect(error.data).to.equal('{"a":1}');
    });
});

describe("the gateway HTTP transport against a busy gateway", () => {
    const fail = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error);
    const busy = () => new Response("too many requests in flight\n", { status: 503 });
    const ok = (id: number) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result: "answer" }));

    /** A client whose attempts are answered by `answers` in turn, the last one repeated, and the ids it sent. */
    function against(answers: ((id: number) => Response)[], waits = [1, 1, 1], timeoutMs = 5_000) {
        const ids: number[] = [];
        const client = new HttpClient("http://gateway", LIMIT, async (_url, init) => {
            init.signal.throwIfAborted();
            const { id } = JSON.parse(init.body) as { id: number };
            ids.push(id);
            return answers[Math.min(ids.length, answers.length) - 1](id);
        }, timeoutMs, waits);
        return { client, ids };
    }

    it("sends a request again that was turned away", async () => {
        const { client, ids } = against([busy, busy, ok]);
        expect(await client.sendRequest("zeno_getHead", [1])).to.equal("answer");
        expect(ids).to.deep.equal([1, 2, 3]);
    });

    it("gives up with a typed error once every wait is used", async () => {
        const { client, ids } = against([busy]);
        const error = await fail(client.sendRequest("zeno_getHead", [1]));
        expect(error).to.be.instanceOf(GatewayBusyError);
        expect(error).to.be.instanceOf(GatewayProtocolError);
        expect(error!.message).to.equal("zeno_getHead: the gateway is serving too many requests at once; retry later");
        expect(ids).to.have.length(4);
    });

    it("sends any other failure only once", async () => {
        const failures: [(id: number) => Response, new (...args: never[]) => Error][] = [
            [() => new Response("the gateway is shutting down", { status: 503 }), GatewayProtocolError],
            [() => new Response("too many requests in flight", { status: 200 }), GatewayProtocolError],
            [(id) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32004, message: "no such send" } })), Error],
        ];
        for (const [answer, type] of failures) {
            const { client, ids } = against([answer, ok]);
            const error = await fail(client.sendRequest("zeno_getReceipt", ["00"]));
            expect(error).to.be.instanceOf(type);
            expect(error).to.not.be.instanceOf(GatewayBusyError);
            expect(ids).to.have.length(1);
        }
    });

    it("ends the wait with the request's time limit", async () => {
        const { client, ids } = against([busy], [60_000], 30);
        const error = await fail(client.sendRequest("zeno_getHead", [1]));
        expect(error!.message).to.equal("zeno_getHead: the gateway did not answer within 30 ms");
        expect(ids).to.have.length(1);
    });

    it("answers a burst of reads from a gateway that serves few at once", async () => {
        const LIMIT_AT_ONCE = 4;
        let running = 0;
        let turnedAway = 0;
        const server = createServer((req, res) => {
            if (running >= LIMIT_AT_ONCE) {
                turnedAway++;
                req.resume();
                res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" }).end("too many requests in flight\n");
                return;
            }
            running++;
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", () =>
                setTimeout(() => {
                    running--;
                    const { id } = JSON.parse(body) as { id: number };
                    res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32004, message: "no batch has reached the tag" } }));
                }, 5)
            );
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const client = await GatewayClient.connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
            const errors = await Promise.all(Array.from({ length: 20 }, () => fail(client.getBatch(1, "latest"))));
            expect(turnedAway).to.be.greaterThan(0);
            for (const error of errors) expect(error).to.be.instanceOf(NotFoundError);
        } finally {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    });
});

describe("a gateway that gives no HTTP answer", () => {
    const fail = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error);

    it("is named with the reason when nothing listens there", async () => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        await new Promise((resolve) => server.close(resolve));
        const error = await fail((await GatewayClient.connect(`http://127.0.0.1:${port}`)).getHead(1));
        expect(error).to.be.instanceOf(GatewayUnreachableError);
        expect(error).to.be.instanceOf(GatewayProtocolError);
        expect(error!.message).to.equal(`the gateway at http://127.0.0.1:${port} could not be reached (ECONNREFUSED)`);
    });

    it("is named by its origin alone, with a browser's own text, and asked only once", async () => {
        let asked = 0;
        const client = new HttpClient("https://user:secret@gateway.example:8443/path?token=secret", LIMIT, async () => {
            asked++;
            throw new TypeError("Failed to fetch");
        });
        const error = await fail(client.sendRequest("zeno_getHead", [1]));
        expect(error!.message).to.equal("the gateway at https://gateway.example:8443 could not be reached (Failed to fetch)");
        expect((error as GatewayUnreachableError).origin).to.equal("https://gateway.example:8443");
        expect(asked).to.equal(1);
    });

    it("is named by its origin where the reason repeats the URL", async () => {
        // The second form is the one a URL parser gives back.
        for (const form of ["https://Gateway.example/a b?token=secret", "https://gateway.example/a%20b?token=secret"]) {
            const client = new HttpClient("https://Gateway.example/a b?token=secret", LIMIT, async () => {
                throw new TypeError(`cannot fetch ${form}, see ${form}`);
            });
            const error = await fail(client.sendRequest("zeno_getHead", [1]));
            expect(error!.message).to.equal(
                "the gateway at https://gateway.example could not be reached (cannot fetch https://gateway.example, see https://gateway.example)"
            );
        }
    });

    it("is not asked over a URL with a user name or password, which fetch refuses", async () => {
        for (const url of ["http://user:secret@gateway.example/?token=secret", "https://user@gateway.example", "http://:secret@gateway.example"]) {
            const error = await fail(GatewayClient.connect(url));
            expect(error).to.be.instanceOf(TypeError);
            expect(error!.message).to.equal("the gateway URL holds a user name or password, which fetch does not accept");
        }
    });

    it("is not blamed for a request that ran into its own time limit", async () => {
        const never: ConstructorParameters<typeof HttpClient>[2] = (_url, init) =>
            new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new TypeError("Failed to fetch"))));
        const error = await fail(new HttpClient("http://gateway", LIMIT, never, 20).sendRequest("zeno_getHead", [1]));
        expect(error).to.not.be.instanceOf(GatewayUnreachableError);
        expect(error!.message).to.equal("zeno_getHead: the gateway did not answer within 20 ms");
    });
});

describe("an HttpClient with the default fetch", () => {
    it("calls fetch without the client as its receiver", async () => {
        const original = globalThis.fetch;
        globalThis.fetch = function (this: unknown) {
            if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
            return Promise.resolve(new Response('{"jsonrpc":"2.0","id":1,"result":"ok"}'));
        } as typeof fetch;
        try {
            expect(await new HttpClient("http://gateway.test").sendRequest("zeno_getHead", [1])).to.equal("ok");
        } finally {
            globalThis.fetch = original;
        }
    });
});
