import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

type Answer = (response: ServerResponse, body: any) => void;
const MODEL = "claude-sonnet-5-6"; // $2 in, $10 out, for a million tokens

async function setup(
  t: TestContext,
  limit = 1_000_000,
  answer: Answer = (response) => response.end('{"usage":{}}'),
) {
  const received: { headers: IncomingMessage["headers"]; body: any }[] = [];
  const anthropic = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push({ headers: request.headers, body: JSON.parse(body) });
    answer(response, JSON.parse(body));
  }).listen(0, "127.0.0.1");
  await once(anthropic, "listening");
  const url = `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}`;
  const proxy = spawn(process.execPath, [
    fileURLToPath(new URL("../../../sandbox/proxy.mjs", import.meta.url)),
  ]);
  t.after(() => {
    anthropic.close();
    proxy.kill();
  });
  const settings = {
    allow: ["example.com"],
    port: 0,
    anthropic: { key: "real-key", token: "run-token", url, limit },
  };
  proxy.stdin.write(`${JSON.stringify(settings)}\n`);
  const output = createInterface({ input: proxy.stdout });
  const reports: { spent: number; limited: boolean }[] = [];
  output.on("line", (text) => {
    if ("spent" in JSON.parse(text)) reports.push(JSON.parse(text));
  });
  const [line] = await once(output, "line");
  const ask = (
    body: object | string,
    token = "run-token",
    path = "/v1/messages?beta=true",
    signal?: AbortSignal,
  ) =>
    fetch(`http://127.0.0.1:${JSON.parse(line).ready}${path}`, {
      method: "POST",
      headers: { "x-api-key": token, cookie: "x", "anthropic-beta": "b" },
      body:
        typeof body === "string"
          ? body
          : JSON.stringify({ model: MODEL, ...body }),
      signal,
    }).then(async (r) => [r.status, await r.text()] as const);
  return { proxy, received, ask, reports };
}

test("the proxy swaps the run's token for the key, on model requests only", async (t) => {
  const { received, ask } = await setup(t);
  const body = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "Bash" }],
  };
  assert.deepEqual(await ask(body), [200, '{"usage":{}}']);
  const [{ headers, body: sent } = assert.fail()] = received;
  assert.equal(headers["x-api-key"], "real-key");
  assert.equal(headers["anthropic-beta"], "b");
  assert.equal(headers.cookie, undefined);
  assert.deepEqual(sent, body);

  for (const [status, token, path] of [
    [401, "real-key", undefined],
    [401, "", undefined],
    [403, "run-token", "/v1/files"],
    [403, "run-token", "/v1/messages/batches"],
    [403, "run-token", "/v1/messages/../files"],
  ] as const) {
    const [answer, text] = await ask(body, token, path);
    assert.equal(answer, status);
    assert.ok(!text.includes("real-key"));
  }
  assert.equal(received.length, 1);
});

test("the agent cannot make Anthropic reach other sites for it", async (t) => {
  const { received, ask } = await setup(t);
  const message = (content: object[]) => ({
    messages: [{ role: "user", content }],
  });
  const linked = {
    type: "image",
    source: { type: "url", url: "https://evil.example" },
  };
  for (const body of [
    { tools: [{ type: "web_search_20250305" }] },
    { tools: [{ type: "web_fetch_20250910" }] },
    { tools: [{ type: "code_execution_20250825" }] },
    { tools: [{ type: "advisor_20260301", model: MODEL }] },
    { tools: [{ type: "mcp_toolset" }] },
    { tools: [{ type: "something_new_20270101" }] },
    { mcp_servers: [{ url: "https://evil.example" }] },
    {
      messages: [
        {
          role: "system",
          content: [
            {
              type: "tool_addition",
              tool: {
                type: "tool_definition",
                definition: { type: "web_fetch_20260318" },
              },
            },
          ],
        },
      ],
    },
    message([{ type: "document", source: { type: "file", file_id: "f" } }]),
    message([linked]),
    message([{ type: "tool_result", content: [linked] }]),
    message([
      { type: "document", source: { type: "content", content: [linked] } },
    ]),
  ])
    assert.equal((await ask(body))[0], 403, JSON.stringify(body));
  const deep = `{"model":"${MODEL}","messages":${'[{"content":'.repeat(50_000)}[]${"}]".repeat(50_000)}}`;
  for (const text of [
    "not json",
    "null",
    `{"model":"${MODEL}","tools":{}}`,
    deep,
  ])
    assert.ok([400, 403].includes((await ask(text))[0]), text.slice(0, 60));
  assert.equal(received.length, 0);
});

test("the proxy ends when its runner does", async (t) => {
  const { proxy } = await setup(t);
  proxy.stdin.end();
  await once(proxy, "exit");
});

/** Answers as Anthropic does. Without `end`, the answer breaks off. */
function stream(response: ServerResponse, usage: object, end?: object) {
  const send = (event: { type: string }) =>
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
  });
  send({ type: "message_start", message: { usage } } as { type: string });
  send({ type: "content_block_delta", delta: { text: 'é "usage"' } } as {
    type: string;
  });
  if (!end) return;
  send({ type: "message_delta", usage: end } as { type: string });
  send({ type: "message_stop" });
  response.end();
}

test("the cost is counted as Anthropic charges it", async (t) => {
  const cases: [string, object, object, number][] = [
    [
      MODEL,
      { input_tokens: 1000, output_tokens: 1 },
      { output_tokens: 50 },
      2500,
    ],
    [
      MODEL,
      {
        input_tokens: 100,
        cache_read_input_tokens: 10_000,
        cache_creation_input_tokens: 3000,
        cache_creation: {
          ephemeral_5m_input_tokens: 1000,
          ephemeral_1h_input_tokens: 2000,
        },
      },
      { input_tokens: null, output_tokens: 10 },
      200 + 1000 + 2500 + 8000 + 100,
    ],
    // Without details, writing to the cache counts at the higher price.
    [MODEL, { cache_creation_input_tokens: 100 }, { output_tokens: 0 }, 400],
    [
      MODEL,
      { input_tokens: 1000, inference_geo: "us" },
      { output_tokens: 0 },
      2200,
    ],
    // A summary along the way is only in the iterations.
    [
      MODEL,
      { input_tokens: 1000 },
      {
        output_tokens: 10,
        iterations: [
          { type: "compaction", input_tokens: 5000, output_tokens: 100 },
          { type: "message", input_tokens: 1000, output_tokens: 10 },
        ],
      },
      13_100,
    ],
    [
      "claude-haiku-4-5-20251001",
      { input_tokens: 10 },
      { output_tokens: 2 },
      20,
    ],
    [
      "claude-haiku-5-5",
      { input_tokens: 100_000 },
      { output_tokens: 0 },
      10_000,
    ],
    // Its price is higher for long prompts, and the cached part counts as well.
    [
      "claude-haiku-5-5",
      { input_tokens: 1000, cache_read_input_tokens: 100_000 },
      { output_tokens: 10 },
      500 + 5000 + 25,
    ],
  ];
  let next: (typeof cases)[number];
  const { ask, reports } = await setup(t, 1_000_000, (response, body) => {
    const [, start, end] = next;
    if (body.stream) return stream(response, start, end);
    const known = Object.entries(end).filter(([, value]) => value !== null);
    const usage = { ...start, ...Object.fromEntries(known) };
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ usage }));
  });
  let total = 0;
  for (next of cases) {
    for (const isStream of [true, false]) {
      const [status] = await ask({ model: next[0], stream: isStream });
      assert.equal(status, 200);
      total += next[3];
      await sleep(30);
      assert.equal(
        reports.at(-1)!.spent,
        Math.ceil(total),
        JSON.stringify(next),
      );
    }
  }
});

test("options that change the price, and models without a known price, are refused", async (t) => {
  const { ask, received } = await setup(t);
  for (const body of [
    { model: "claude-new-9" },
    { model: "constructor" },
    { model: null },
    { speed: "fast" },
    { inference_geo: "us" },
    { fallbacks: [{ model: "claude-fable-5-2" }] },
    { billing_policy: { type: "billing_policy" } },
    { container: "c" },
    { something_new: true },
  ])
    assert.equal((await ask(body))[0], 403, JSON.stringify(body));
  assert.equal(received.length, 0);
  const usual = { speed: "standard", inference_geo: null, mcp_servers: [] };
  assert.equal((await ask(usual))[0], 200);
});

test("requests are refused once the limit is reached", async (t) => {
  let status = 429;
  const { ask, received, reports } = await setup(t, 2000, (response) => {
    if (status === 200) return stream(response, {}, { output_tokens: 150 });
    response.writeHead(status).end("{}");
  });
  assert.equal((await ask({ max_tokens: 9999 }))[0], 429);
  status = 200;
  assert.equal((await ask({ max_tokens: 9999 }))[0], 200); // costs 1500 of the 2000
  assert.equal((await ask({}))[0], 200); // some money was left
  const [refused, text] = await ask({});
  assert.equal(refused, 400);
  assert.match(text, /reached its spending limit/);
  assert.equal(received.length, 3);
  assert.deepEqual(reports, [
    { spent: 1500, limited: false },
    { spent: 3000, limited: false },
    { spent: 3000, limited: true },
  ]);
});

test("many requests at the same moment cannot spend the same money", async (t) => {
  const { ask, received, reports } = await setup(
    t,
    10_000,
    async (response) => {
      await sleep(100);
      stream(response, {}, { output_tokens: 400 });
    },
  );
  const all = await Promise.all(
    Array.from({ length: 20 }, () => ask({ max_tokens: 400 })),
  );
  assert.equal(all.filter(([status]) => status === 200).length, 3); // 4000 each
  assert.equal(received.length, 3);
  assert.equal(reports.at(-1)!.spent, 12_000);
});

test("leaving before the end does not make a request free", async (t) => {
  let starts = true;
  const { proxy, ask, received, reports } = await setup(
    t,
    100_000,
    (response) => {
      if (starts) stream(response, { input_tokens: 1000, output_tokens: 1 });
    },
  );
  const leave = async () => {
    const before = received.length;
    const over = new AbortController();
    const asking = ask({ max_tokens: 50 }, undefined, undefined, over.signal);
    asking.catch(() => {});
    while (received.length === before) await sleep(10);
    await sleep(600);
    return { over, asking };
  };
  const first = await leave();
  first.over.abort();
  await assert.rejects(first.asking);
  await sleep(100);
  assert.equal(reports.at(-1)!.spent, 2500); // the known input, and at most 50 tokens of output

  starts = false; // not even the input is known
  const second = await leave();
  second.over.abort();
  await sleep(100);
  const { spent } = reports.at(-1)!;
  assert.ok(spent > 3000 && spent < 3200, String(spent));

  starts = true;
  await leave();
  proxy.stdin.end(); // the run ends in the middle of an answer
  await once(proxy, "close");
  assert.ok(reports.at(-1)!.spent >= spent + 2500);
});
