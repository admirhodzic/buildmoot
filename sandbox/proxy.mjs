// The sandbox's only way out. It runs in a container of its own, where the agent cannot change it.
//
// 1. It opens encrypted connections to the approved hosts, on port 443.
// 2. It passes model requests to Anthropic, replacing the run's token with the workspace's key.
//    It counts what they cost, and refuses them once the run has reached its limit.
//
// It refuses everything else. The first line of its input holds the settings, so the key is never in
// a command or in the container's settings. When the input ends, the runner is gone and so is this
// proxy: an agent that nobody watches must not go on spending money.
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createInterface } from "node:readline";
import { createBudget, hasPrice, meter } from "./spending.mjs";

const MAX_BODY = 32 * 1024 * 1024;
const MESSAGES = "/v1/messages";
const PATHS = [MESSAGES, "/v1/messages/count_tokens"];
const FIELDS = new Set(
  `cache_control compaction context_management diagnostics max_tokens messages metadata model
  output_config output_format service_tier stop_sequences stream system temperature thinking
  tool_choice tools top_k top_p`.split(/\s+/),
);
/** Tools that the agent runs in its sandbox. Anthropic runs the others, such as web search. */
const LOCAL_TOOL =
  /^(custom|(bash|text_editor|memory|computer|computer_toolset|browser_toolset|wait)_\d{8}|tool_search_tool_(bm25|regex)(_\d{8})?)$/;
const log = (entry) => console.log(JSON.stringify(entry));
const digest = (text) => createHash("sha256").update(text).digest();

const lines = createInterface({ input: process.stdin });
lines.once("line", (line) => start(JSON.parse(line)));
lines.on("close", () => {
  for (const finish of underWay) finish();
  process.exit();
});
const underWay = new Set(); // ways to count the requests that have no answer yet

function start({ allow = [], anthropic = null, port = 8080 }) {
  const allowed = new Set(allow.map((host) => host.toLowerCase()));
  const budget = createBudget(anthropic?.limit ?? 0, log);

  const server = http.createServer(async (request, response) => {
    const refuse = (status, message) => {
      log({
        refused: `${request.method} ${request.url.split("?")[0]}`,
        message,
      });
      request.resume();
      if (response.headersSent) return response.destroy();
      response.writeHead(status, { "content-type": "application/json" });
      const error = {
        type: "invalid_request_error",
        message: `Buildmoot: ${message}`,
      };
      response.end(JSON.stringify({ type: "error", error }));
    };
    // A full address means a plain HTTP request to some other site.
    if (!anthropic || !request.url.startsWith("/")) {
      return refuse(403, "only HTTPS to approved hosts is allowed");
    }
    const { pathname, search } = new URL(request.url, "http://proxy");
    const token =
      request.headers["x-api-key"] ??
      request.headers.authorization?.replace(/^Bearer /i, "");
    if (!timingSafeEqual(digest(token ?? ""), digest(anthropic.token))) {
      return refuse(401, "unknown run token");
    }
    if (request.method !== "POST" || !PATHS.includes(pathname)) {
      return refuse(403, "this part of the API is not allowed");
    }

    let body;
    let problem;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        if ((size += chunk.length) > MAX_BODY)
          return refuse(413, "the request is too large");
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      problem = problemOf(body);
    } catch {
      return refuse(400, "the request is not readable");
    }
    if (problem) return refuse(403, problem);

    // Written out again from what was checked, so both sides read the request the same way.
    const text = Buffer.from(JSON.stringify(body));
    const headers = {
      "content-type": "application/json",
      "content-length": text.length,
    };
    for (const [name, value] of Object.entries(request.headers)) {
      if (
        /^(accept|user-agent|x-app|anthropic-(version|beta)|x-stainless-.*)$/.test(
          name,
        )
      ) {
        headers[name] = value;
      }
    }
    headers["x-api-key"] = anthropic.key;

    let finish = () => {};
    let usage = null;
    if (pathname === MESSAGES) {
      usage = meter(body, text.length);
      const settle = await budget.reserve(usage.most);
      // Claude Code does not repeat a request that was refused with this status.
      if (!settle) return refuse(400, "this run reached its spending limit");
      if (response.destroyed) return settle(0); // the agent did not wait
      finish = (isCut = true) => {
        underWay.delete(finish);
        settle(usage.cost(isCut));
      };
      underWay.add(finish);
    }
    const url = new URL(pathname + search, anthropic.url);
    const send = url.protocol === "https:" ? https.request : http.request;
    const upstream = send(url, { method: "POST", headers }, (answer) => {
      log({ model: pathname, status: answer.statusCode });
      if (usage && answer.statusCode === 200) {
        const type = answer.headers["content-type"] ?? "";
        const isStream = type.startsWith("text/event-stream");
        usage.accept();
        answer.on("data", (chunk) =>
          attempt(() => usage.read(chunk, isStream)),
        );
        answer.on("end", () => attempt(() => usage.end(isStream)));
        answer.on("close", () => finish(false));
      } else finish(false);
      response.writeHead(answer.statusCode, answer.headers);
      answer.on("error", () => response.destroy()).pipe(response);
    });
    upstream.on("error", () => {
      finish(false);
      refuse(502, "Anthropic cannot be reached");
    });
    response.on("close", () => {
      finish(); // does nothing if the whole answer has arrived
      upstream.destroy(); // stop paying when the agent stops
    });
    upstream.end(text);
  });

  server.on("connect", (request, client, head) => {
    client.on("error", () => {});
    const [host, targetPort] = request.url.toLowerCase().split(":");
    if (!allowed.has(host) || targetPort !== "443") {
      log({ refused: request.url });
      return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const upstream = net.connect(443, host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  server.listen(port, () =>
    log({ ready: server.address().port, limit: anthropic?.limit }),
  );
}

/** What cannot be read must not stop the proxy. The request then costs what was guessed. */
function attempt(work) {
  try {
    work();
  } catch (error) {
    log({ unreadable: String(error) });
  }
}

/**
 * Anthropic can open web pages, run code and call other servers for a request. That would be a way
 * around the approved hosts. Some options also change the price. So only what is known to be harmless
 * is allowed. Returns the reason to refuse a request, or null.
 */
function problemOf(body) {
  if (!hasPrice(body?.model))
    return `the price of the model ${body?.model} is not known`;
  for (const [name, value] of Object.entries(body)) {
    const isDefault =
      value === null ||
      (name === "speed" && value === "standard") ||
      (name === "inference_geo" && value === "global") ||
      (name === "mcp_servers" && value.length === 0);
    if (!FIELDS.has(name) && !isDefault)
      return `the option ${name} is not allowed`;
  }
  return (
    problemIn(body.tools?.map((definition) => ({ definition }))) ??
    problemIn(body.system) ??
    problemIn(body.messages)
  );
}

/** Looks through messages, and through everything inside them. */
function problemIn(content) {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    // A conversation can also add a tool along the way.
    const tool = block?.definition ?? block?.tool?.definition;
    if (tool && !LOCAL_TOOL.test(tool.type ?? "custom"))
      return `the tool ${tool.type} is not allowed`;
    if (["url", "file"].includes(block?.source?.type))
      return "files from outside the sandbox are not allowed";
    const problem =
      problemIn(block?.content) ?? problemIn(block?.source?.content);
    if (problem) return problem;
  }
  return null;
}
