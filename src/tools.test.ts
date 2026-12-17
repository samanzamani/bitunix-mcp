/**
 * Tool and HTTP-client tests. Every request goes to an in-process fake fetch:
 * nothing here talks to Bitunix, and the API credentials are dummy strings.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BitunixClient, BitunixApiError, MAX_RESPONSE_BYTES } from "./http.js";
import { loadConfig, type Config } from "./config.js";
import { registerFuturesTools } from "./tools/futures.js";
import { registerSpotTools } from "./tools/spot.js";

const DUMMY_KEY = "dummyApiKey0000";
const DUMMY_SECRET = "dummySecret0000";

interface Captured {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

type Responder = (req: Captured) => { status?: number; body: string };

function fakeFetch(responder: Responder) {
  const calls: Captured[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: Captured = {
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: (init?.headers as Record<string, string>) ?? {},
      body: (init?.body as string | null | undefined) ?? null,
    };
    calls.push(req);
    const { status = 200, body } = responder(req);
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

const ok = (data: unknown) => () => ({ body: JSON.stringify({ code: 0, msg: "Success", data }) });

function makeConfig(overrides: Partial<Config> = {}): Config {
  return { apiKey: DUMMY_KEY, secretKey: DUMMY_SECRET, tradingEnabled: false, ...overrides };
}

async function connect(config: Config, responder: Responder) {
  const fake = fakeFetch(responder);
  const bitunix = new BitunixClient(config, { fetchImpl: fake.impl, sleep: async () => {} });
  const server = new McpServer({ name: "test", version: "0" });
  registerFuturesTools(server, bitunix, config);
  registerSpotTools(server, bitunix, config);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0" });
  await client.connect(clientT);
  return { client, calls: fake.calls };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text: string }>;
  return content.map((c) => c.text).join("\n");
}

// ---------------------------------------------------------------- registration

test("trading tools are not registered unless BITUNIX_ENABLE_TRADING=true", async () => {
  const { client } = await connect(makeConfig(), ok({}));
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.some((n) => /place|cancel/.test(n)), names.join(","));
  for (const name of [
    "futures_get_order_detail",
    "futures_get_history_trades",
    "futures_get_funding_rate_batch",
    "futures_get_funding_rate_history",
    "futures_get_position_tiers",
    "futures_get_leverage_margin_mode",
    "futures_get_pending_tpsl_orders",
    "futures_get_history_tpsl_orders",
  ]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
});

test("trading tools are registered when trading is enabled", async () => {
  const { client } = await connect(makeConfig({ tradingEnabled: true }), ok({}));
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const name of ["futures_place_order", "futures_cancel_orders", "spot_place_order", "spot_cancel_orders"]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
});

// ---------------------------------------------------------------- market data

test("futures_get_depth sends a documented limit and rejects others", async () => {
  const { client, calls } = await connect(makeConfig(), ok({ asks: [], bids: [] }));

  await client.callTool({ name: "futures_get_depth", arguments: { symbol: "BTCUSDT", limit: "max" } });
  assert.equal(calls[0]!.url.pathname, "/api/v1/futures/market/depth");
  assert.equal(calls[0]!.url.searchParams.get("limit"), "max");

  await client.callTool({ name: "futures_get_depth", arguments: { symbol: "BTCUSDT", limit: 15 } });
  assert.equal(calls[1]!.url.searchParams.get("limit"), "15");

  const bad = await client.callTool({ name: "futures_get_depth", arguments: { symbol: "BTCUSDT", limit: 200 } });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 2, "an invalid limit must not reach the network");
});

test("public tools send no credentials", async () => {
  const { client, calls } = await connect(makeConfig(), ok([]));
  await client.callTool({
    name: "futures_get_funding_rate_history",
    arguments: { symbol: "ETHUSDT", startTime: 1, endTime: 2, limit: 50 },
  });
  const req = calls[0]!;
  assert.equal(req.url.host, "fapi.bitunix.com");
  assert.equal(req.url.pathname, "/api/v1/futures/market/get_funding_rate_history");
  assert.equal(req.url.searchParams.get("limit"), "50");
  assert.equal(req.headers["api-key"], undefined);
  assert.equal(req.headers.sign, undefined);
});

// ---------------------------------------------------------------- private reads

test("futures_get_history_orders forwards every documented filter, signed", async () => {
  const { client, calls } = await connect(makeConfig(), ok({ orderList: [], total: 0 }));
  await client.callTool({
    name: "futures_get_history_orders",
    arguments: {
      symbol: "BTCUSDT",
      status: "CANCELED",
      type: "LIMIT",
      startTime: 1700000000000,
      endTime: 1700000100000,
      skip: 10,
      limit: 100,
      queryCanceled: true,
    },
  });
  const q = calls[0]!.url.searchParams;
  assert.equal(calls[0]!.url.pathname, "/api/v1/futures/trade/get_history_orders");
  assert.equal(q.get("status"), "CANCELED");
  assert.equal(q.get("type"), "LIMIT");
  assert.equal(q.get("skip"), "10");
  assert.equal(q.get("limit"), "100");
  assert.equal(q.get("queryCanceled"), "true");
  assert.equal(calls[0]!.headers["api-key"], DUMMY_KEY);
  assert.match(calls[0]!.headers.sign ?? "", /^[0-9a-f]{64}$/);
});

test("history tools reject startTime later than endTime before any request", async () => {
  const { client, calls } = await connect(makeConfig(), ok({}));
  const res = await client.callTool({
    name: "futures_get_history_positions",
    arguments: { startTime: 2000, endTime: 1000 },
  });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);
});

test("futures_get_order_detail needs orderId or clientId", async () => {
  const { client, calls } = await connect(makeConfig(), ok({}));
  const res = await client.callTool({ name: "futures_get_order_detail", arguments: {} });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);

  await client.callTool({ name: "futures_get_order_detail", arguments: { clientId: "my-order-1" } });
  assert.equal(calls[0]!.url.searchParams.get("clientId"), "my-order-1");
});

test("private tools fail clearly without credentials", async () => {
  const { client, calls } = await connect(makeConfig({ apiKey: null, secretKey: null }), ok({}));
  const res = await client.callTool({ name: "futures_get_account", arguments: {} });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /requires API credentials/);
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------- trading (mock only)

test("futures_place_order validates documented requirements locally", async () => {
  const { client, calls } = await connect(makeConfig({ tradingEnabled: true }), ok({ orderId: "1" }));
  const base = { symbol: "BTCUSDT", side: "BUY", qty: "0.001" };

  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...base, orderType: "LIMIT" }, /price is required/],
    [{ ...base, orderType: "MARKET", tradeSide: "CLOSE" }, /positionId is required/],
    [{ ...base, orderType: "MARKET", tpPrice: "70000", tpOrderType: "LIMIT" }, /tpOrderPrice is required/],
    [{ ...base, orderType: "MARKET", slPrice: "60000", slOrderType: "LIMIT" }, /slOrderPrice is required/],
  ];
  for (const [args, pattern] of cases) {
    const res = await client.callTool({ name: "futures_place_order", arguments: args });
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.match(textOf(res), pattern);
  }
  assert.equal(calls.length, 0, "invalid orders must never reach the network");
});

test("futures_place_order builds a signed POST with only the given fields (mock)", async () => {
  const { client, calls } = await connect(makeConfig({ tradingEnabled: true }), ok({ orderId: "123" }));
  const res = await client.callTool({
    name: "futures_place_order",
    arguments: { symbol: "BTCUSDT", side: "BUY", orderType: "LIMIT", qty: "0.001", price: "50000", effect: "GTC" },
  });
  assert.notEqual(res.isError, true);
  const req = calls[0]!;
  assert.equal(req.method, "POST");
  assert.equal(req.url.pathname, "/api/v1/futures/trade/place_order");
  assert.deepEqual(JSON.parse(req.body ?? ""), {
    symbol: "BTCUSDT",
    side: "BUY",
    orderType: "LIMIT",
    qty: "0.001",
    price: "50000",
    effect: "GTC",
  });
  assert.match(req.headers.sign ?? "", /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------- HTTP client

test("GET requests retry on Bitunix rate-limit codes, then succeed", async () => {
  let n = 0;
  const { client, calls } = await connect(makeConfig(), () => {
    n++;
    return n < 3
      ? { body: JSON.stringify({ code: 10006, msg: "Request too frequently" }) }
      : { body: JSON.stringify({ code: 0, data: { ok: true } }) };
  });
  const res = await client.callTool({ name: "futures_get_tickers", arguments: {} });
  assert.notEqual(res.isError, true);
  assert.equal(calls.length, 3);
});

test("POST requests are never retried, even on rate limits", async () => {
  const { client, calls } = await connect(makeConfig({ tradingEnabled: true }), () => ({
    body: JSON.stringify({ code: 10005, msg: "Too many requests" }),
  }));
  const res = await client.callTool({
    name: "futures_place_order",
    arguments: { symbol: "BTCUSDT", side: "BUY", orderType: "MARKET", qty: "0.001" },
  });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 1);
});

test("known error codes carry an actionable hint", async () => {
  const fake = fakeFetch(() => ({ body: JSON.stringify({ code: 10011, msg: "timestamp" }) }));
  const bitunix = new BitunixClient(makeConfig(), { fetchImpl: fake.impl, sleep: async () => {} });
  await assert.rejects(
    bitunix.privateGet("https://fapi.bitunix.com", "/api/v1/futures/account", { marginCoin: "USDT" }),
    (err: unknown) => err instanceof BitunixApiError && err.code === 10011 && /clock/.test(err.message)
  );
});

test("error text never contains the credentials", async () => {
  const fake = fakeFetch(() => ({ status: 500, body: `boom ${DUMMY_KEY} ${DUMMY_SECRET}` }));
  const bitunix = new BitunixClient(makeConfig(), { fetchImpl: fake.impl, sleep: async () => {} });
  await assert.rejects(
    bitunix.privateGet("https://fapi.bitunix.com", "/api/v1/futures/account", {}),
    (err: unknown) =>
      err instanceof Error && !err.message.includes(DUMMY_KEY) && !err.message.includes(DUMMY_SECRET)
  );
});

test("responses over the size cap are rejected while streaming", async () => {
  const big = "x".repeat(MAX_RESPONSE_BYTES + 1);
  const fake = fakeFetch(() => ({ body: big }));
  const bitunix = new BitunixClient(makeConfig(), { fetchImpl: fake.impl });
  await assert.rejects(
    bitunix.publicGet("https://fapi.bitunix.com", "/api/v1/futures/market/tickers"),
    /size limit/
  );
});

test("string error codes are treated as errors too", async () => {
  const fake = fakeFetch(() => ({ body: JSON.stringify({ code: "10002", msg: "Parameter Error" }) }));
  const bitunix = new BitunixClient(makeConfig(), { fetchImpl: fake.impl });
  await assert.rejects(
    bitunix.publicGet("https://fapi.bitunix.com", "/api/v1/futures/market/tickers"),
    /Bitunix error 10002/
  );
});

test("loadConfig still works with the new client", () => {
  const cfg = loadConfig({} as NodeJS.ProcessEnv);
  assert.equal(new BitunixClient(cfg).hasCredentials, false);
});
