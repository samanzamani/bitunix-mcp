import { buildAuthHeaders } from "./sign.js";
import type { Config } from "./config.js";

/**
 * Hardened HTTP client for the Bitunix REST APIs.
 *
 * - Base URLs are pinned constants; no URL component ever comes from tool input
 *   except validated query/body values.
 * - Every request has a hard timeout (covering the body read, not just the
 *   headers) and a response size cap enforced while streaming.
 * - API credentials are redacted from any error text before it can reach the
 *   MCP client.
 * - Read-only GET requests are retried a small number of times on Bitunix
 *   rate-limit errors. POST requests are never retried, so an order can never
 *   be submitted twice by this client.
 */

export const FUTURES_BASE_URL = "https://fapi.bitunix.com";
export const SPOT_BASE_URL = "https://openapi.bitunix.com";

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 5_000_000;
export const MAX_GET_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;

/** Bitunix error codes (futures "Error code" page) that mean "slow down". */
const RATE_LIMIT_CODES = new Set([10005, 10006]);

/**
 * Short, actionable hints for the error codes an operator is most likely to
 * hit. Text taken from the meaning of each code on the Bitunix error code page.
 */
const ERROR_HINTS: Record<number, string> = {
  10002: "A request parameter was rejected by Bitunix.",
  10003: "No API key was sent. Set BITUNIX_API_KEY and BITUNIX_SECRET_KEY.",
  10004: "This machine's IP is not in the API key's IP whitelist on Bitunix.",
  10005: "Rate limit exceeded. Wait and try again.",
  10006: "Requests sent too quickly. Wait and try again.",
  10007: "Signature rejected. Check that BITUNIX_SECRET_KEY matches the API key.",
  10011: "Request timestamp is more than 60 seconds off Bitunix server time. Sync this machine's clock (NTP).",
  403: "This API key does not have permission for this operation.",
};

export type QueryParams = Record<string, string>;

interface BitunixEnvelope {
  code?: unknown;
  msg?: string;
  message?: string;
  data?: unknown;
}

export class BitunixApiError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly httpStatus: number | null
  ) {
    super(message);
    this.name = "BitunixApiError";
  }

  get isRateLimit(): boolean {
    return (this.code !== null && RATE_LIMIT_CODES.has(this.code)) || this.httpStatus === 429;
  }
}

export interface ClientOptions {
  /** Injected for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests so retries don't actually wait. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class BitunixClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: Config,
    options: ClientOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.sleep = options.sleep ?? defaultSleep;
  }

  get hasCredentials(): boolean {
    return Boolean(this.config.apiKey && this.config.secretKey);
  }

  private redact(text: string): string {
    let out = text;
    if (this.config.apiKey) out = out.split(this.config.apiKey).join("[REDACTED]");
    if (this.config.secretKey) out = out.split(this.config.secretKey).join("[REDACTED]");
    return out;
  }

  private requireCredentials(): { apiKey: string; secretKey: string } {
    if (!this.config.apiKey || !this.config.secretKey) {
      throw new Error(
        "This tool requires API credentials. Set BITUNIX_API_KEY and BITUNIX_SECRET_KEY in the server environment."
      );
    }
    return { apiKey: this.config.apiKey, secretKey: this.config.secretKey };
  }

  async publicGet(baseUrl: string, path: string, params: QueryParams = {}): Promise<unknown> {
    return this.withGetRetry(() => this.request({ baseUrl, path, method: "GET", params, signed: false }));
  }

  async privateGet(baseUrl: string, path: string, params: QueryParams = {}): Promise<unknown> {
    return this.withGetRetry(() => this.request({ baseUrl, path, method: "GET", params, signed: true }));
  }

  /** Never retried: a POST may place or cancel an order. */
  async privatePost(baseUrl: string, path: string, body: Record<string, unknown>): Promise<unknown> {
    return this.request({ baseUrl, path, method: "POST", body, signed: true });
  }

  private async withGetRetry(fn: () => Promise<unknown>): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof BitunixApiError && err.isRateLimit && attempt < MAX_GET_RETRIES) {
          await this.sleep(RETRY_BASE_DELAY_MS * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }
  }

  private async readBodyCapped(response: Response): Promise<string> {
    const lengthHeader = response.headers.get("content-length");
    if (lengthHeader && Number(lengthHeader) > MAX_RESPONSE_BYTES) {
      throw new Error("Response exceeds size limit.");
    }
    if (!response.body) return "";

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response exceeds size limit.");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async request(opts: {
    baseUrl: string;
    path: string;
    method: "GET" | "POST";
    params?: QueryParams;
    body?: Record<string, unknown>;
    signed: boolean;
  }): Promise<unknown> {
    const url = new URL(opts.path, opts.baseUrl);
    const params = opts.params ?? {};
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      language: "en-US",
    };

    let bodyText: string | undefined;
    if (opts.method === "POST" && opts.body) {
      bodyText = JSON.stringify(opts.body);
    }

    if (opts.signed) {
      const { apiKey, secretKey } = this.requireCredentials();
      const authHeaders =
        opts.method === "POST"
          ? buildAuthHeaders({ apiKey, secretKey, body: bodyText ?? "" })
          : buildAuthHeaders({ apiKey, secretKey, queryParams: params });
      Object.assign(headers, authHeaders);
    }

    // One timer covers connecting, headers AND reading the body, so a server
    // that sends headers and then trickles the body cannot hang the tool.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(url, {
        method: opts.method,
        headers,
        body: bodyText ?? null,
        signal: controller.signal,
        redirect: "error",
      });
      text = await this.readBodyCapped(response);
    } catch (err) {
      if (err instanceof Error && err.message === "Response exceeds size limit.") throw err;
      const reason = controller.signal.aborted
        ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : err instanceof Error
          ? err.message
          : String(err);
      throw new Error(this.redact(`Request to Bitunix failed: ${reason}`));
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new BitunixApiError(
        this.redact(`Bitunix HTTP ${response.status}: ${text.slice(0, 500)}`),
        null,
        response.status
      );
    }

    let parsed: BitunixEnvelope;
    try {
      parsed = JSON.parse(text) as BitunixEnvelope;
    } catch {
      throw new Error(this.redact(`Bitunix returned non-JSON response: ${text.slice(0, 200)}`));
    }
    if (parsed === null || typeof parsed !== "object") {
      throw new Error(this.redact(`Bitunix returned an unexpected response: ${text.slice(0, 200)}`));
    }

    const code = typeof parsed.code === "string" && /^-?\d+$/.test(parsed.code) ? Number(parsed.code) : parsed.code;
    if (typeof code === "number" && code !== 0) {
      const msg = parsed.msg ?? parsed.message ?? "unknown error";
      const hint = ERROR_HINTS[code];
      throw new BitunixApiError(
        this.redact(`Bitunix error ${code}: ${msg}${hint ? ` (${hint})` : ""}`),
        code,
        response.status
      );
    }

    return parsed.data ?? parsed;
  }
}
