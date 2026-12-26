import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PROVIDERS, TESTED_MODELS } from "@buildmoot/shared";

type Answer = (response: ServerResponse, body: any) => void;
const MODEL = "claude-sonnet-5-6"; // $2 in, $10 out, for a million tokens

/** Repeats a check until it passes. Reports do not come with the answer, so they may be later. */
async function soon(check: () => void) {
  for (const end = Date.now() + 5000; ; await sleep(5))
    try {
      return check();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
}

async function setup(
  t: TestContext,
  limit = 1_000_000,
  answer: Answer = (response) => response.end('{"usage":{}}'),
  provider = "anthropic",
  file = fileURLToPath(new URL("../../../sandbox/proxy.mjs", import.meta.url)),
  more: (host: string) => object = () => ({}),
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
  const proxy = spawn(process.execPath, [file]);
  t.after(() => {
    anthropic.close();
    proxy.kill();
  });
  const settings = {
    allow: ["example.com"],
    port: 0,
    model: {
      ...{ provider, key: "real-key", token: "run-token" },
      ...{ url, limit, ...more(new URL(url).host) },
    },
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
      headers: {
        ...(["openai", "open"].includes(provider)
          ? { authorization: `Bearer ${token}`, originator: "codex" }
          : { "x-api-key": token, "anthropic-beta": "b" }),
        cookie: "x",
      },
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
      await soon(() =>
        assert.equal(
          reports.at(-1)!.spent,
          Math.ceil(total),
          JSON.stringify(next),
        ),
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
  await soon(() =>
    assert.deepEqual(reports, [
      { spent: 1500, limited: false },
      { spent: 3000, limited: false },
      { spent: 3000, limited: true },
    ]),
  );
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
  await soon(() => assert.equal(reports.at(-1)!.spent, 12_000));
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
  // The known input, and at most 50 tokens of output.
  await soon(() => assert.equal(reports.at(-1)!.spent, 2500));

  starts = false; // not even the input is known
  const second = await leave();
  second.over.abort();
  await soon(() => assert.ok(reports.at(-1)!.spent > 2500));
  const { spent } = reports.at(-1)!;
  assert.ok(spent > 3000 && spent < 3200, String(spent));

  starts = true;
  await leave();
  proxy.stdin.end(); // the run ends in the middle of an answer
  await once(proxy, "close");
  await soon(() => assert.ok(reports.at(-1)!.spent >= spent + 2500));
});

test("another provider needs only its own file", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "buildmoot-proxy-"));
  t.after(() => rmSync(folder, { recursive: true, maxRetries: 3 }));
  const sandbox = fileURLToPath(new URL("../../../sandbox/", import.meta.url));
  cpSync(sandbox, folder, { recursive: true });
  writeFileSync(
    path.join(folder, "providers", "example.mjs"),
    `export const name = "Example";
    export const paths = { "/ask": true };
    export const tokenOf = (headers) => headers["x-api-key"];
    export const authorize = (key) => ({ authorization: "Bearer " + key });
    export const HEADERS = /^accept$/;
    export const LIMIT_STATUS = 402;
    export const errorOf = (message) => ({ wrong: message });
    export const problemOf = (body) => (body.secretly ? "not that" : null);
    export const meter = () => ({
      most: 10,
      accept() {}, read() {}, end() {},
      cost: () => 60,
    });`,
  );
  const { ask, received, reports } = await setup(
    ...[t, 100, undefined, "example", path.join(folder, "proxy.mjs")],
  );
  const to = (path: string, body = {}) => ask(body, undefined, path);
  assert.equal((await to("/ask"))[0], 200);
  const { headers } = received[0]!;
  assert.equal(headers.authorization, "Bearer real-key");
  assert.equal(headers["x-api-key"], undefined);
  assert.equal((await to("/v1/messages"))[0], 403); // that is Anthropic's
  assert.deepEqual(await to("/ask", { secretly: true }), [
    403,
    '{"wrong":"Buildmoot: not that"}',
  ]);
  assert.equal((await to("/ask"))[0], 200);
  assert.equal((await to("/ask"))[0], 402);
  await soon(() =>
    assert.deepEqual(reports.at(-1), { spent: 120, limited: true }),
  );
  assert.equal(received.length, 2);
});

const CHAT = "/chat/completions";
const GLM = TESTED_MODELS[0]!; // $1.40 in, $0.26 from the cache, $4.40 out, for a million tokens
const setupOpen = async (
  t: TestContext,
  {
    limit = 1_000_000,
    answer,
    more,
  }: {
    limit?: number;
    answer?: Answer;
    more?: (host: string) => object;
  } = {},
) => {
  const s = await setup(
    ...([t, limit, answer, "open", undefined] as const),
    (host) => ({
      ...{ url: `http://${host}/api/v1`, open: GLM },
      ...{ network: { privateHosts: [host] }, ...more?.(host) },
    }),
  );
  const ask = (body: object = {}, path = CHAT, token?: string) =>
    s.ask(
      {
        ...{ model: GLM.model, stream: true, max_tokens: 1000 },
        ...{ messages: [{ role: "user", content: "Hi" }], ...body },
      },
      ...[token, path],
    );
  return { ...s, ask };
};

test("OpenCode reaches only its own model, and only where the run allows", async (t) => {
  const { ask, received } = await setupOpen(t);
  assert.equal((await ask())[0], 200);
  const [{ headers, body } = assert.fail()] = received;
  assert.equal(headers.authorization, "Bearer real-key");
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.provider, undefined); // only OpenRouter knows it
  const picture = (url: string) => ({
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url } }] },
    ],
  });
  assert.equal((await ask(picture("data:image/png;base64,AA")))[0], 200);
  for (const wrong of [
    { model: "openai/gpt-6.3-astra" },
    { provider: { only: ["x"] } },
    { plugins: [{ id: "web" }] },
    { models: ["other"] },
    { tools: [{ type: "openrouter:web_search" }] },
    picture("https://evil.example"),
  ])
    assert.equal((await ask(wrong))[0], 403, JSON.stringify(wrong));
  assert.equal((await ask({}, "/models"))[0], 403);
  assert.equal((await ask({}, CHAT, "real-key"))[0], 401);
  assert.equal(received.length, 2);
});

test("an open-weight model in a private network is never reached", async (t) => {
  for (const [name, network] of [
    ["127.0.0.1", {}],
    ["localhost", { blocked: [] }],
    ["127.0.0.1", { privateHosts: ["127.0.0.1:1"] }],
  ] as const) {
    const { ask, received } = await setupOpen(t, {
      more: (host) => ({
        ...{ url: `https://${name}:${host.split(":")[1]}/v1`, network },
      }),
    });
    const [status, text] = await ask();
    assert.equal(status, 403);
    assert.match(text, /cannot be used: .*(not public|private network)/);
    assert.equal(received.length, 0);
  }
});

test("the cost of an open-weight model is counted with the prices that people entered", async (t) => {
  let usage: object | null = {
    ...{ prompt_tokens: 1000, completion_tokens: 100, cost: 0.5 },
    prompt_tokens_details: { cached_tokens: 400 },
  };
  const { ask, reports } = await setupOpen(t, {
    limit: 5000,
    answer(response, { stream }) {
      if (!stream) return response.end(JSON.stringify({ usage }));
      response.writeHead(200, { "content-type": "text/event-stream" });
      const say = (event: object) =>
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      say({ choices: [{ delta: { content: '"usage"' } }], usage: null });
      if (usage) say({ choices: [], usage });
      response.end("data: [DONE]\n\n");
    },
  });
  // 600 × 1.4 + 400 × 0.26 + 100 × 4.4. What the address says that it cost does not count.
  await ask();
  await soon(() => assert.equal(reports.at(-1)!.spent, 1384));
  await ask({ stream: false });
  await soon(() => assert.equal(reports.at(-1)!.spent, 2768));
  usage = null;
  await ask(); // without a count, it is guessed and not free
  await soon(() => assert.ok(reports.at(-1)!.spent > 2768));
  usage = { prompt_tokens: 4000, completion_tokens: 0 };
  await ask();
  const [status, text] = await ask();
  assert.equal(status, 400); // OpenCode repeats a request after some others
  assert.match(text, /spending limit/);
  assert.equal(reports.at(-1)!.limited, true);
});

test("the models that people can choose cost what Buildmoot says", async () => {
  for (const [provider, { models }] of Object.entries(PROVIDERS)) {
    const file = `../../../sandbox/providers/${provider}.mjs`;
    const { meter } = await import(file);
    for (const { id, price } of models) {
      const usage = meter(
        { model: id, max_tokens: 0, max_output_tokens: 0 },
        0,
      );
      const words = (input: number, output: number) => {
        const counts = { input_tokens: input, output_tokens: output };
        const m = meter({ model: id }, 0);
        m.accept();
        m.read(
          Buffer.from(JSON.stringify({ model: id, usage: counts })),
          false,
        );
        m.end(false);
        return m.cost(false);
      };
      assert.ok(usage);
      assert.equal(words(1000, 0), 1000 * price[0], id);
      assert.equal(words(0, 1000), 1000 * price[1], id);
    }
  }
});

const SOL = "gpt-6.2-sol"; // $2 in, $10 out, for a million tokens
const RESPONSES = "/v1/responses";
const local = { type: "function", name: "wait" };
/** Like a request that Codex makes. */
const codex = (changes: object = {}) => ({
  ...{ model: SOL, stream: true, store: false, tool_choice: "auto" },
  ...{ include: ["reasoning.encrypted_content"], prompt_cache_key: "k" },
  input: [
    {
      ...{ type: "additional_tools", role: "developer" },
      tools: [{ type: "namespace", name: "functions", tools: [local] }],
    },
    { role: "user", content: [{ type: "input_text", text: "Hi" }] },
  ],
  ...changes,
});
/** Answers as OpenAI does, where the usage is in the last event. */
const respond = (
  response: ServerResponse,
  usage: object | null,
  { type = "completed", model = SOL } = {},
) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const say = (event: { type: string }) =>
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const created = { type: "response.created", response: { usage: null } };
  say(created);
  // What a model writes must not be taken for the end.
  const delta = 'data: {"type":"response.completed","response":{"usage":{}}}';
  say({ type: "response.output_text.delta", ...{ delta } });
  if (usage)
    say({ type: `response.${type}`, ...{ response: { model, usage } } });
};
const setupOpenAI = async (
  t: TestContext,
  limit?: number,
  answer: Answer = (response) => {
    respond(response, {});
    response.end();
  },
) => {
  const s = await setup(t, limit, answer, "openai");
  const ask = (body: object, path = RESPONSES, token?: string) =>
    s.ask({ ...codex(), ...body }, token, path);
  /** What the run has spent after its next report, which comes just after the answer. */
  const spentAfter = async (work: () => Promise<unknown>) => {
    const { length } = s.reports;
    await work();
    while (s.reports.length === length) await sleep(5);
    return s.reports.at(-1)!.spent;
  };
  return { ...s, ask, spentAfter };
};

test("Codex reaches only what it needs at OpenAI", async (t) => {
  const { ask, received } = await setupOpenAI(t);
  assert.equal((await ask({}))[0], 200);
  const { headers, body } = received[0]!;
  assert.equal(headers.authorization, "Bearer real-key");
  assert.equal(headers.originator, "codex");
  assert.equal(headers.cookie, undefined);
  // A project's own setting must not make the run dearer than what is counted.
  assert.deepEqual(body, { ...codex(), service_tier: "default" });

  assert.equal((await ask({}, RESPONSES, "other"))[0], 401);
  for (const path of ["/v1/files", "/v1/responses/compact", "/v1/messages"])
    assert.equal((await ask({}, path))[0], 403);

  const said = (content: object) => ({
    input: [{ role: "user", content: [content] }],
  });
  const url = "https://example.com/x";
  const data = "data:image/png;base64,AA==";
  const search = { type: "web_search" };
  for (const refused of [
    { tools: [search] },
    { tools: [{ type: "mcp", server_url: url }] },
    { tools: [{ type: "tool_search" }] }, // OpenAI would do the searching
    { input: [{ type: "additional_tools", tools: [search] }] },
    {
      input: [
        {
          type: "additional_tools",
          tools: [{ type: "namespace", name: "n", tools: [search] }],
        },
      ],
    },
    { input: [{ type: "tool_search_output", tools: [search] }] },
    { input: [{ type: "web_search_call" }] },
    { input: [{ id: "msg_1" }] }, // something that OpenAI has stored
    said({ type: "input_image", image_url: url }),
    said({ type: "input_image", image_url: data, file_id: "file-1" }),
    said({ type: "input_file", file_url: url }),
    {
      input: [
        {
          type: "function_call_output",
          output: [{ type: "input_image", image_url: url }],
        },
      ],
    },
    { store: true },
    { store: undefined }, // means true
    { previous_response_id: "resp_1" },
    { background: true },
    { service_tier: "fast" },
    { model: "gpt-unknown" },
  ]) {
    const [status, text] = await ask(refused);
    assert.equal(status, 403, JSON.stringify(refused));
    assert.match(JSON.parse(text).error.message, /^Buildmoot: /);
  }
  assert.equal(received.length, 1);

  for (const allowed of [
    { tools: [local, { type: "tool_search", execution: "client" }] },
    { input: [{ type: "compaction_trigger" }] },
    said({ type: "input_image", image_url: data }),
    { previous_response_id: null, service_tier: "auto" },
  ])
    assert.equal((await ask(allowed))[0], 200, JSON.stringify(allowed));
  assert.equal(received.at(-1)!.body.service_tier, "default");
});

test("the cost is counted as OpenAI charges it", async (t) => {
  let next: Parameters<typeof respond>[1];
  let options: Parameters<typeof respond>[2];
  const { ask, spentAfter } = await setupOpenAI(t, 1e9, (response) => {
    if (options) respond(response, next, options);
    else response.end(JSON.stringify({ model: SOL, usage: next }));
    response.end();
  });
  let before = 0;
  const cost = async (usage: object, how: typeof options | null = {}) => {
    next = usage;
    options = how ?? undefined;
    const spent = await spentAfter(() => ask({ stream: how !== null }));
    const difference = spent - before;
    before = spent;
    return difference;
  };
  const cached = {
    input_tokens: 12_000,
    input_tokens_details: {
      cached_tokens: 4000,
      cache_write_tokens: 7000,
      cache_write_tokens_details: {
        ttl_30m_tokens: 3000,
        ttl_12h_tokens: 4000,
      },
    },
    output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 60 }, // part of the output
  };
  const plain = { input_tokens: 1000, output_tokens: 100 };
  assert.equal(await cost(plain), 3000);
  assert.equal(await cost(plain, null), 3000); // not streamed
  // 1000 plain, 3000 at 1.25 times, 4000 at 2.5 times, 4000 read, and 100 out
  assert.equal(await cost(cached), 2000 + 7500 + 20_000 + 400 + 1000);
  assert.equal(await cost(plain, { type: "incomplete" }), 3000);
  assert.equal(await cost(plain, { type: "failed" }), 3000);
  // It answered with a cheaper model, by its full name.
  assert.equal(await cost(plain, { model: "gpt-6.1-terra-2026-10-01" }), 1500);
  // Above 272,000 tokens, everything in the request costs more.
  const most = { input_tokens: 272_000, output_tokens: 100 };
  assert.equal(await cost(most), 545_000);
  assert.equal(await cost({ ...most, input_tokens: 272_001 }), 1_089_504);
});

test("a Codex run ends at its limit, and leaving early is not free", async (t) => {
  let ends = false;
  const s = await setupOpenAI(t, 5000, (response) => {
    respond(response, ends ? { input_tokens: 3000 } : null);
    response.end(); // without the last event, as when the connection breaks
  });
  const { ask, received, reports, spentAfter } = s;
  const spent = await spentAfter(() => ask({}));
  assert.ok(spent > 300 && spent < 3000, String(spent)); // a guess
  ends = true;
  assert.equal(await spentAfter(() => ask({})), spent + 6000);
  const [status, text] = await ask({});
  assert.equal(status, 400);
  assert.deepEqual(JSON.parse(text).error, {
    message: "Buildmoot: this run reached its spending limit",
    ...{ type: "invalid_request_error", param: null, code: null },
  });
  await soon(() =>
    assert.deepEqual(reports.at(-1), { spent: spent + 6000, limited: true }),
  );
  assert.equal(received.length, 2);
});
