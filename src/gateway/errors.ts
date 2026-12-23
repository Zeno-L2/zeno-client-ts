import { MESSAGE_LIMIT, bounded, show } from "../format.js";

/** An error answered by the gateway, with its JSON-RPC code. */
export class GatewayError extends Error {
    constructor(
        message: string,
        public readonly code: number,
        public readonly method?: string,
        public readonly data?: string
    ) {
        super(message);
        this.name = new.target.name;
    }
}

export class UnknownDomainError extends GatewayError {}
/** The tag is not served: `pending` from a remote gateway, or state older than `finalized`. */
export class TagUnavailableError extends GatewayError {}
export class DomainInconsistentError extends GatewayError {}
export class NotFoundError extends GatewayError {}
export class UnknownViewError extends GatewayError {}
export class SimulationUnavailableError extends GatewayError {}

/** Why the gateway asks the caller to retry a simulation. */
export type SimulationRetryReason = "busy" | "stopped" | "restarting";

const RETRYABLE = new Map<string, SimulationRetryReason>([
    ["no simulator is free; retry later", "busy"],
    ["the simulator stopped during the simulation; retry", "stopped"],
    ["the simulator is restarting under the domain's new runtimeConfig; retry", "restarting"],
]);

/** A -32006 answer the gateway asks the caller to retry. */
export class SimulationRetryableError extends SimulationUnavailableError {
    constructor(message: string, code: number, method: string | undefined, data: string | undefined, readonly reason: SimulationRetryReason) {
        super(message, code, method, data);
    }
}
export class InvalidParamsError extends GatewayError {}

/** The domain does not implement a profile the caller needs. */
export class UnsupportedProfileError extends Error {
    constructor(public readonly profile: string, public readonly domainId: number) {
        super(`domain ${show(domainId)} does not implement the ${show(profile)} profile`);
        this.name = "UnsupportedProfileError";
    }
}

/** No encoder is registered for an interface encoding. */
export class UnsupportedEncodingError extends Error {
    constructor(public readonly encoding: string) {
        super(`no interface encoder is registered for ${show(encoding)}`);
        this.name = "UnsupportedEncodingError";
    }
}

/** A proof or root check failed. `check` names the step that failed. */
export class GatewayVerificationError extends Error {
    constructor(public readonly method: string, public readonly check: string, detail?: string) {
        super(`${method}: ${check} failed${detail ? `: ${detail}` : ""}`);
        this.name = "GatewayVerificationError";
    }
}

/**
 * The gateway connection broke the protocol or a transport limit: a
 * malformed message, too many requests in flight, or a request that
 * got no answer in time.
 */
export class GatewayProtocolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "GatewayProtocolError";
    }
}

/**
 * A request got no HTTP answer at all: the gateway is down, its URL is
 * wrong, or the browser refused the answer because the gateway does not
 * allow the page's origin. A browser does not tell these apart.
 */
export class GatewayUnreachableError extends GatewayProtocolError {
    constructor(readonly origin: string, reason: string) {
        super(`the gateway at ${origin} could not be reached (${reason})`);
        this.name = "GatewayUnreachableError";
    }
}

/**
 * The gateway was serving as many requests at once as it allows, and
 * turned this one away without running it, each time it was sent. Retry
 * later.
 */
export class GatewayBusyError extends GatewayProtocolError {
    constructor(readonly method: string) {
        super(`${method}: the gateway is serving too many requests at once; retry later`);
        this.name = "GatewayBusyError";
    }
}

/** A gateway response is larger than the response size limit. The transport stops reading once the limit is passed. */
export class ResponseSizeError extends GatewayProtocolError {
    constructor(readonly method: string, readonly limit: number) {
        super(`${method}: response size failed: the response is larger than the limit of ${show(limit)} bytes`);
        this.name = "ResponseSizeError";
    }
}

/**
 * The client cannot confirm the answer's tag at its own Settlement
 * height, and the answer contradicts nothing Settlement holds: the
 * client's height and the gateway's last poll differ. Retry. One that
 * persists means the gateway is behind or misreports its tag.
 */
export class StaleAnswerError extends GatewayVerificationError {
    constructor(method: string, detail: string) {
        super(method, "height lag", detail);
        this.name = "StaleAnswerError";
    }
}

const BY_CODE: Record<number, new (message: string, code: number, method?: string, data?: string) => GatewayError> = {
    [-32001]: UnknownDomainError,
    [-32002]: TagUnavailableError,
    [-32003]: DomainInconsistentError,
    [-32004]: NotFoundError,
    [-32005]: UnknownViewError,
    [-32006]: SimulationUnavailableError,
    [-32602]: InvalidParamsError,
};

/**
 * Maps a transport error carrying a JSON-RPC code to its typed error.
 * An error without a numeric code is a transport failure and passes
 * through unchanged.
 */
export function mapGatewayError(error: unknown, method: string): unknown {
    if (error instanceof GatewayError) return error;
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "number") return error;
    const raw = (error as { message?: unknown }).message;
    const message = raw === undefined ? "gateway error" : bounded(String(raw), MESSAGE_LIMIT);
    const rawData = (error as { data?: unknown }).data;
    // A reply's data arrives already shown; any other error shows it
    // here.
    const data = rawData === undefined ? undefined : typeof rawData === "string" ? bounded(rawData, 1000) : show(rawData);
    const reason = code === -32006 ? RETRYABLE.get(message) : undefined;
    if (reason !== undefined) return new SimulationRetryableError(message, code, method, data, reason);
    const Type = BY_CODE[code] ?? GatewayError;
    return new Type(message, code, method, data);
}
