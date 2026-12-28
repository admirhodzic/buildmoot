// The sandbox's only way out. It runs where the agent cannot change it: in a container of its own, or
// beside the runner when a hosted provider has the sandbox.
//
// 1. It opens encrypted connections to the approved hosts, on port 443.
// 2. It passes model requests to one provider, replacing the run's token with the workspace's key.
//    It counts what they cost, and refuses them once the run has reached its limit. What is allowed
//    and what it costs differs, so each provider has a file in `providers`.
//
// It refuses everything else. The first line of its input holds the settings, so the key is never in
// a command or in the container's settings. When the input ends, the runner is gone and so is this
// proxy: an agent that nobody watches must not go on spending money.
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createInterface } from "node:readline";
import { guard, NotPublic } from "./addresses.mjs";
import { createBudget } from "./spending.mjs";

const MAX_BODY = 32 * 1024 * 1024;
const log = (entry) => console.log(JSON.stringify(entry));
const digest = (text) => createHash("sha256").update(text).digest();

const lines = createInterface({ input: process.stdin });
lines.once("line", (line) => start(JSON.parse(line)));
lines.on("close", () => {
  for (const finish of underWay) finish();
  process.exit();
});
const underWay = new Set(); // ways to count the requests that have no answer yet

async function start({ allow = [], model = null, port = 8080, host }) {
  const allowed = new Set(allow.map((host) => host.toLowerCase()));
  const budget = createBudget(model?.limit ?? 0, log);
  const file = model && (await import(`./providers/${model.provider}.mjs`));
  /** What differs from model to model is in the settings. */
  const provider = file?.create?.(model) ?? file;

  const server = http.createServer(async (request, response) => {
    const refuse = (status, message) => {
      log({
        refused: `${request.method} ${request.url.split("?")[0]}`,
        message,
      });
      request.resume();
      if (response.headersSent) return response.destroy();
      response.writeHead(status, { "content-type": "application/json" });
      const text = `Buildmoot: ${message}`;
      response.end(JSON.stringify(provider?.errorOf(text) ?? { error: text }));
    };
    // A full address means a plain HTTP request to some other site.
    if (!provider || !request.url.startsWith("/")) {
      return refuse(403, "only HTTPS to approved hosts is allowed");
    }
    const { pathname, search } = new URL(request.url, "http://proxy");
    const token = provider.tokenOf(request.headers);
    if (!timingSafeEqual(digest(token ?? ""), digest(model.token))) {
      return refuse(401, "unknown run token");
    }
    if (request.method !== "POST" || !Object.hasOwn(provider.paths, pathname)) {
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
      problem = provider.problemOf(body);
    } catch {
      return refuse(400, "the request is not readable");
    }
    if (problem) return refuse(403, problem);

    // Written out again from what was checked, so both sides read the request the same way.
    const sent = provider.prepare?.(body) ?? body;
    const text = Buffer.from(JSON.stringify(sent));
    const headers = {
      "content-type": "application/json",
      "content-length": text.length,
    };
    for (const [name, value] of Object.entries(request.headers)) {
      if (provider.HEADERS.test(name)) headers[name] = value;
    }
    Object.assign(headers, provider.authorize(model.key));

    let finish = () => {};
    let usage = null;
    if (provider.paths[pathname]) {
      usage = provider.meter(body, text.length);
      const settle = await budget.reserve(usage.most);
      if (!settle)
        return refuse(
          provider.LIMIT_STATUS,
          "this run reached its spending limit",
        );
      if (response.destroyed) return settle(0); // the agent did not wait
      finish = (isCut = true) => {
        underWay.delete(finish);
        settle(usage.cost(isCut));
      };
      underWay.add(finish);
    }
    const url = new URL(model.url.replace(/\/$/, "") + pathname + search);
    const send = url.protocol === "https:" ? https.request : http.request;
    const options = { method: "POST", headers };
    try {
      // Owners enter the addresses of open-weight models. The others are Buildmoot's own choice.
      if (model.open) Object.assign(options, guard(url.href, model.network));
    } catch (error) {
      finish(false);
      return refuse(403, `the model cannot be used: ${error.message}`);
    }
    const upstream = send(url, options, (answer) => {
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
    upstream.on("error", (error) => {
      finish(false);
      if (error instanceof NotPublic)
        return refuse(403, `the model cannot be used: ${error.message}`);
      refuse(502, `${provider.name} cannot be reached`);
    });
    response.on("close", () => {
      finish(); // does nothing if the whole answer has arrived
      upstream.destroy(); // stop paying when the agent stops
    });
    upstream.end(text);
  });

  server.on("connect", (request, client, head) => {
    client.on("error", () => {});
    const [name, targetPort] = request.url.toLowerCase().split(":");
    if (!allowed.has(name) || targetPort !== "443") {
      log({ refused: request.url });
      return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const upstream = net.connect(443, name, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  server.listen(port, host, () =>
    log({ ready: server.address().port, limit: model?.limit }),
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
